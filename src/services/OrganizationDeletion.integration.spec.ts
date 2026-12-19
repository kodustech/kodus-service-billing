import "reflect-metadata";
import { randomUUID } from "crypto";

import { AppDataSource as db } from "../config/database";
import { ConnectionLicense } from "../entities/ConnectionLicense";
import { CreditAutoTopUpReservation } from "../entities/CreditAutoTopUpReservation";
import {
  CreditLedgerEntry,
  CreditLedgerEntryType,
} from "../entities/CreditLedgerEntry";
import { DeletedOrganizationRefund } from "../entities/DeletedOrganizationRefund";
import { OrganizationDeletionState } from "../entities/OrganizationDeletionState";
import { OrganizationLicense } from "../entities/OrganizationLicense";
import { GitTool, UserLicense } from "../entities/UserLicense";
import { OrganizationDeletion1796400000000 } from "../migrations/1796400000000-OrganizationDeletion";
import { typeOrmDeletionStore as store } from "./TypeOrmDeletionStore";

// Opt-in, disposable local PostgreSQL only (scripts/test-auto-topup-budget.sh).
const integration =
  process.env.BILLING_INTEGRATION === "1" ? describe : describe.skip;

integration("organization deletion store — real PostgreSQL", () => {
  const repo = <T extends object>(entity: new () => T) =>
    db.getRepository(entity);
  let org: string;
  let license: OrganizationLicense;

  beforeAll(async () => {
    if (
      db.options.type !== "postgres" ||
      db.options.host !== "127.0.0.1" ||
      db.options.database !== "autotopup_test"
    ) {
      throw new Error(
        "Integration tests require a disposable local autotopup_test database",
      );
    }
    await db.initialize();
    await db.query('CREATE SCHEMA IF NOT EXISTS "billing"');
    await db.synchronize(true);
    // The tables come from the migration, not from synchronize.
    const runner = db.createQueryRunner();
    try {
      const migration = new OrganizationDeletion1796400000000();
      await migration.down(runner);
      await migration.up(runner);
      await migration.up(runner);
    } finally {
      await runner.release();
    }
  });
  afterAll(async () => {
    if (db.isInitialized) await db.destroy();
  });

  beforeEach(async () => {
    org = randomUUID();
    license = await repo(OrganizationLicense).save(
      repo(OrganizationLicense).create({
        organizationId: org,
        teamId: randomUUID(),
        stripeCustomerId: `cus_${org.slice(0, 8)}`,
        stripeSubscriptionId: `sub_${org.slice(0, 8)}`,
      }),
    );
  });

  it("creates the tables in the billing schema, exactly as the entities expect", async () => {
    const tables: Array<{ table_name: string }> = await db.query(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'billing'
          AND table_name IN ('organization_deletion_states', 'deleted_org_refunds')
        ORDER BY table_name`,
    );
    expect(tables.map((t) => t.table_name)).toEqual([
      "deleted_org_refunds",
      "organization_deletion_states",
    ]);

    const pending = await db.driver.createSchemaBuilder().log();
    const touching = pending.upQueries
      .map((q) => q.query)
      .filter((q) =>
        /organization_deletion_states|deleted_org_refunds/.test(q),
      );
    expect(touching).toEqual([]);
  });

  it("keeps the first deletion of an organization, and finds it by its Stripe ids", async () => {
    const first = randomUUID();
    await store.createState(org, first);
    const again = await store.createState(org, randomUUID());
    expect(again.deletionId).toBe(first);

    await store.saveState({
      ...again,
      stripeCustomerIds: ["cus_a"],
      stripeSubscriptionIds: ["sub_a", "sub_b"],
    });

    expect(
      (await store.findStateByStripeIds({ customerId: "cus_a" }))
        ?.organizationId,
    ).toBe(org);
    expect(
      (await store.findStateByStripeIds({ subscriptionId: "sub_b" }))
        ?.organizationId,
    ).toBe(org);
    expect(
      await store.findStateByStripeIds({ customerId: "cus_none" }),
    ).toBeNull();
    expect(await store.findStateByStripeIds({})).toBeNull();
  });

  it("reads pending top-ups, late auto top-ups and the recorded payments from the ledger", async () => {
    await repo(CreditAutoTopUpReservation).insert([
      { key: `k1-${org}`, licenseId: license.id, creditUsd: 50 },
      { key: `k2-${org}`, licenseId: license.id, creditUsd: 50 },
    ]);
    const since = new Date(Date.now() - 60_000);
    await repo(CreditLedgerEntry).insert([
      {
        organizationId: org,
        teamId: license.teamId,
        type: CreditLedgerEntryType.PURCHASE,
        amountUsd: 50,
        balanceAfterUsd: 50,
        usageKey: `stripe:pi:pi_auto_${org}`,
        metadata: { auto: true, stripePaymentIntentId: `pi_auto_${org}` },
      },
      {
        organizationId: org,
        teamId: license.teamId,
        type: CreditLedgerEntryType.PURCHASE,
        amountUsd: 20,
        balanceAfterUsd: 70,
        usageKey: `stripe:checkout:cs_${org}`,
        metadata: {
          stripeSessionId: `cs_${org}`,
          stripePaymentIntentId: `pi_pack_${org}`,
        },
      },
    ]);

    expect(await store.pendingTopUpLicenses([license.id])).toEqual([
      license.id,
    ]);
    expect(await store.pendingTopUpLicenses([])).toEqual([]);
    expect(await store.autoTopUpsSince(org, since)).toEqual([
      { paymentIntentId: `pi_auto_${org}`, createdAt: expect.any(Date) },
    ]);
    expect(
      await store.autoTopUpsSince(org, new Date(Date.now() + 60_000)),
    ).toEqual([]);
    expect((await store.recordedPaymentRefs(org)).sort()).toEqual(
      [`cs_${org}`, `pi_auto_${org}`, `pi_pack_${org}`].sort(),
    );
  });

  it("purges every billing record of the organization and keeps its tombstone", async () => {
    const connection = await repo(ConnectionLicense).save(
      repo(ConnectionLicense).create({
        organizationLicenseId: license.id,
        organizationId: org,
        teamId: license.teamId,
        connectionId: "gl-b",
      }),
    );
    await repo(UserLicense).insert([
      {
        git_id: "1",
        git_tool: GitTool.GITHUB,
        assignedAt: new Date(),
        organizationLicenseId: license.id,
      },
      {
        git_id: "2",
        git_tool: GitTool.GITLAB,
        assignedAt: new Date(),
        organizationLicenseId: license.id,
        connectionLicenseId: connection.id,
      },
    ]);
    await repo(CreditAutoTopUpReservation).insert({
      key: `k-${org}`,
      licenseId: license.id,
      creditUsd: 50,
    });
    await repo(CreditLedgerEntry).insert({
      organizationId: org,
      type: CreditLedgerEntryType.DEBIT,
      amountUsd: -1,
      balanceAfterUsd: -1,
      usageKey: `u-${org}`,
    });
    const other = await repo(OrganizationLicense).save(
      repo(OrganizationLicense).create({
        organizationId: randomUUID(),
        teamId: randomUUID(),
      }),
    );
    await store.createState(org, randomUUID());

    await store.purgeRecords(org, [license.id]);

    expect(
      await repo(OrganizationLicense).countBy({ organizationId: org }),
    ).toBe(0);
    expect(await repo(ConnectionLicense).countBy({ organizationId: org })).toBe(
      0,
    );
    expect(
      await repo(UserLicense).countBy({ organizationLicenseId: license.id }),
    ).toBe(0);
    expect(
      await repo(CreditAutoTopUpReservation).countBy({ licenseId: license.id }),
    ).toBe(0);
    expect(await repo(CreditLedgerEntry).countBy({ organizationId: org })).toBe(
      0,
    );
    expect(await repo(OrganizationLicense).countBy({ id: other.id })).toBe(1);
    expect(
      await repo(OrganizationDeletionState).countBy({ organizationId: org }),
    ).toBe(1);
  });

  it("records a refund once, then marks it refunded", async () => {
    const pi = `pi_${org}`;
    await store.insertRefund({
      paymentIntentId: pi,
      organizationId: org,
      reason: "late",
    });
    await store.insertRefund({
      paymentIntentId: pi,
      organizationId: org,
      reason: "again",
    });
    expect(await store.getRefund(pi)).toMatchObject({
      status: "pending",
      reason: "late",
    });

    await store.markRefunded(pi, "re_1");

    expect(
      await repo(DeletedOrganizationRefund).findOneByOrFail({
        paymentIntentId: pi,
      }),
    ).toMatchObject({
      status: "refunded",
      refundId: "re_1",
    });
  });
});
