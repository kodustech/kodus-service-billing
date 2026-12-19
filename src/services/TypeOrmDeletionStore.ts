import { In } from "typeorm";

import { AppDataSource } from "../config/database";
import { ConnectionLicense } from "../entities/ConnectionLicense";
import { CreditAutoTopUpReservation } from "../entities/CreditAutoTopUpReservation";
import {
  CreditLedgerEntry,
  CreditLedgerEntryType,
} from "../entities/CreditLedgerEntry";
import { DeletedOrganizationRefund } from "../entities/DeletedOrganizationRefund";
import { OrganizationDeletionState } from "../entities/OrganizationDeletionState";
import { OrganizationLicense } from "../entities/OrganizationLicense";
import { UserLicense } from "../entities/UserLicense";
import type { DeletionStore } from "./OrganizationDeletionService";

const states = () => AppDataSource.getRepository(OrganizationDeletionState);
const refunds = () => AppDataSource.getRepository(DeletedOrganizationRefund);
const ledger = () => AppDataSource.getRepository(CreditLedgerEntry);

/** The deletion's store on billing's Postgres. */
export const typeOrmDeletionStore: DeletionStore = {
  getState: (organizationId) => states().findOne({ where: { organizationId } }),

  async createState(organizationId, deletionId) {
    await states()
      .createQueryBuilder()
      .insert()
      .values({ organizationId, deletionId, frozenAt: new Date() })
      .orIgnore()
      .execute();
    return states().findOneOrFail({ where: { organizationId } });
  },

  async saveState(state) {
    await states().save(state as OrganizationDeletionState);
  },

  async findStateByStripeIds({ customerId, subscriptionId }) {
    if (!customerId && !subscriptionId) return null;
    return states()
      .createQueryBuilder("s")
      .where(":customer = ANY(s.stripeCustomerIds)", {
        customer: customerId ?? "",
      })
      .orWhere(":subscription = ANY(s.stripeSubscriptionIds)", {
        subscription: subscriptionId ?? "",
      })
      .getOne();
  },

  licensesOf: (organizationId) =>
    AppDataSource.getRepository(OrganizationLicense).find({
      where: { organizationId },
    }),

  connectionLicensesOf: (organizationId) =>
    AppDataSource.getRepository(ConnectionLicense).find({
      where: { organizationId },
    }),

  async pendingTopUpLicenses(licenseIds) {
    if (!licenseIds.length) return [];
    const rows = await AppDataSource.getRepository(CreditAutoTopUpReservation)
      .createQueryBuilder("r")
      .select('DISTINCT r."licenseId"', "licenseId")
      .where('r."licenseId" IN (:...licenseIds)', { licenseIds })
      .getRawMany<{ licenseId: string }>();
    return rows.map((row) => row.licenseId);
  },

  async autoTopUpsSince(organizationId, since) {
    const rows = await ledger()
      .createQueryBuilder("l")
      .where("l.organizationId = :organizationId", { organizationId })
      .andWhere("l.type = :type", { type: CreditLedgerEntryType.PURCHASE })
      // createdAt is timestamp without time zone holding UTC: a Date would
      // be sent with the process's offset, which Postgres drops.
      .andWhere("l.createdAt >= :since", { since: since.toISOString() })
      .andWhere("l.metadata->>'auto' = 'true'")
      .andWhere("l.metadata->>'stripePaymentIntentId' IS NOT NULL")
      .getMany();
    return rows.map((row) => ({
      paymentIntentId: String(row.metadata.stripePaymentIntentId),
      createdAt: row.createdAt,
    }));
  },

  async recordedPaymentRefs(organizationId) {
    const rows = await ledger()
      .createQueryBuilder("l")
      .select("l.metadata ->> 'stripeSessionId'", "session")
      .addSelect("l.metadata ->> 'stripePaymentIntentId'", "intent")
      .where("l.organizationId = :organizationId", { organizationId })
      .getRawMany<{ session: string | null; intent: string | null }>();
    return [
      ...new Set(
        rows
          .flatMap((r) => [r.session, r.intent])
          .filter((r): r is string => !!r),
      ),
    ];
  },

  async purgeRecords(organizationId, licenseIds) {
    await AppDataSource.transaction(async (manager) => {
      if (licenseIds.length) {
        await manager.delete(UserLicense, {
          organizationLicenseId: In(licenseIds),
        });
        await manager.delete(CreditAutoTopUpReservation, {
          licenseId: In(licenseIds),
        });
      }
      await manager.delete(ConnectionLicense, { organizationId });
      await manager.delete(CreditLedgerEntry, { organizationId });
      await manager.delete(OrganizationLicense, { organizationId });
    });
  },

  getRefund: (paymentIntentId) =>
    refunds().findOne({ where: { paymentIntentId } }),

  async insertRefund(row) {
    await refunds()
      .createQueryBuilder()
      .insert()
      .values(row)
      .orIgnore()
      .execute();
  },

  async markRefunded(paymentIntentId, refundId) {
    await refunds().update(
      { paymentIntentId },
      { status: "refunded", refundId },
    );
  },
};
