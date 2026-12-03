import type Stripe from "stripe";

import type { ConnectionLicense } from "../entities/ConnectionLicense";
import type { OrganizationDeletionState } from "../entities/OrganizationDeletionState";
import type { OrganizationLicense } from "../entities/OrganizationLicense";

/** Refused because the organization is being or has been deleted. */
export class OrganizationDeletingError extends Error {
  constructor() {
    super("ORGANIZATION_DELETING");
  }
}

/** Refused because billing has not confirmed that nothing can charge any more. */
export class BillingNotClosedError extends Error {
  constructor() {
    super("BILLING_NOT_CLOSED");
  }
}

type StateRow = Pick<
  OrganizationDeletionState,
  | "organizationId"
  | "deletionId"
  | "frozenAt"
  | "closedAt"
  | "purgedAt"
  | "stripeCustomerIds"
  | "stripeSubscriptionIds"
  | "handledPaymentRefs"
>;

/** What the deletion reads and writes; TypeORM-backed in production. */
export interface DeletionStore {
  getState(organizationId: string): Promise<StateRow | null>;
  createState(organizationId: string, deletionId: string): Promise<StateRow>;
  saveState(state: StateRow): Promise<void>;
  findStateByStripeIds(ids: {
    customerId?: string;
    subscriptionId?: string;
  }): Promise<StateRow | null>;
  licensesOf(organizationId: string): Promise<Partial<OrganizationLicense>[]>;
  connectionLicensesOf(
    organizationId: string,
  ): Promise<Partial<ConnectionLicense>[]>;
  /** Licenses holding a reserved auto top-up whose outcome is not settled. */
  pendingTopUpLicenses(licenseIds: string[]): Promise<string[]>;
  autoTopUpsSince(
    organizationId: string,
    since: Date,
  ): Promise<Array<{ paymentIntentId: string; createdAt: Date }>>;
  /** Checkout sessions and payment intents the ledger recorded. */
  recordedPaymentRefs(organizationId: string): Promise<string[]>;
  purgeRecords(organizationId: string, licenseIds: string[]): Promise<void>;
  getRefund(paymentIntentId: string): Promise<{ status: string } | null>;
  insertRefund(row: {
    paymentIntentId: string;
    organizationId: string;
    reason: string;
  }): Promise<void>;
  markRefunded(paymentIntentId: string, refundId: string): Promise<void>;
}

/** Drives an auto top-up attempt that may already be at Stripe to its outcome. */
export interface TopUpSettler {
  settle(licenseId: string): Promise<void>;
}

export interface DeletionPreview {
  trialEndsAt: string | null;
  subscriptions: Array<{
    scope: "workspace" | "connection";
    planType: string | null;
    status: string;
    renewsAt: string | null;
  }>;
  creditBalanceUsd: number;
}

export interface CloseResult {
  done: boolean;
  subscriptions: Array<{ id: string; scope: string; status: string }>;
  pendingTopUps: number;
  refundedTopUps: number;
}

const ENDED = new Set(["canceled", "incomplete_expired"]);
const log = (message: string, fields: Record<string, unknown>) =>
  console.log(JSON.stringify({ message, ...fields }));

/**
 * Billing's side of a Kodus organization deletion, driven by the deletion
 * runner through idempotent calls keyed by the deletion id:
 *
 *   freeze  from then on, checkouts, credit purchases, auto top-ups and
 *           debits refuse the organization
 *   close   cancels every subscription in scope (the workspace's and each
 *           Git connection's), expires open checkouts, replays in-flight
 *           top-ups to their outcome, refunds top-ups charged after the
 *           freeze, detaches the saved cards; done only when Stripe confirms
 *           nothing is active and no top-up is left unsettled
 *   purge   deletes billing's records, keeping a tombstone of ids
 *
 * Stripe events of a deleted organization meet the tombstone first: a
 * replay of a recorded payment changes nothing, and a payment never
 * recorded is refunded exactly once.
 */
export class OrganizationDeletionService {
  constructor(
    private readonly stripe: Pick<
      Stripe,
      "subscriptions" | "checkout" | "paymentMethods" | "refunds" | "invoices"
    >,
    private readonly store: DeletionStore,
    private readonly topUps: TopUpSettler,
  ) {}

  async isFrozen(organizationId: string | undefined): Promise<boolean> {
    return !!organizationId && !!(await this.store.getState(organizationId));
  }

  async assertNotFrozen(organizationId: string | undefined): Promise<void> {
    if (await this.isFrozen(organizationId)) {
      throw new OrganizationDeletingError();
    }
  }

  async preview(organizationId: string): Promise<DeletionPreview> {
    const [licenses, connections] = await Promise.all([
      this.store.licensesOf(organizationId),
      this.store.connectionLicensesOf(organizationId),
    ]);
    const subscriptions = await Promise.all(
      [
        ...licenses.map((l) => ({ scope: "workspace" as const, license: l })),
        ...connections.map((c) => ({
          scope: "connection" as const,
          license: c,
        })),
      ]
        .filter(({ license }) => license.stripeSubscriptionId)
        .map(async ({ scope, license }) => {
          const subscription = await this.stripe.subscriptions.retrieve(
            license.stripeSubscriptionId as string,
          );
          const periodEnd = (
            subscription as unknown as {
              current_period_end?: number;
            }
          ).current_period_end;
          return {
            scope,
            planType: (license.planType as string) ?? null,
            status: subscription.status,
            renewsAt: periodEnd
              ? new Date(periodEnd * 1000).toISOString()
              : null,
          };
        }),
    );
    const trial = licenses.find((l) => l.trialEnd);
    return {
      trialEndsAt: trial?.trialEnd
        ? new Date(trial.trialEnd).toISOString()
        : null,
      subscriptions,
      creditBalanceUsd: licenses.reduce(
        (sum, l) => sum + Number(l.creditBalanceUsd ?? 0),
        0,
      ),
    };
  }

  async freeze(organizationId: string, deletionId: string) {
    const state = await this.store.createState(organizationId, deletionId);
    log("organization_deletion_frozen", {
      organizationId,
      deletionId: state.deletionId,
    });
    return { frozen: true };
  }

  async close(
    organizationId: string,
    deletionId: string,
  ): Promise<CloseResult> {
    const state = await this.store.createState(organizationId, deletionId);
    const [licenses, connections] = await Promise.all([
      this.store.licensesOf(organizationId),
      this.store.connectionLicensesOf(organizationId),
    ]);

    const customerIds = [
      ...new Set([
        ...state.stripeCustomerIds,
        ...licenses
          .map((l) => l.stripeCustomerId)
          .filter((c): c is string => !!c),
      ]),
    ];

    const inScope = [
      ...licenses.map((l) => ({
        scope: "workspace",
        id: l.stripeSubscriptionId,
      })),
      ...connections.map((c) => ({
        scope: "connection",
        id: c.stripeSubscriptionId,
      })),
    ].filter((s): s is { scope: string; id: string } => !!s.id);
    // Stripe may hold a subscription the records never got, e.g. a checkout
    // whose webhook had not been processed: it would renew after the purge.
    const known = new Set(inScope.map((s) => s.id));
    for (const customer of customerIds) {
      const listed = await this.listAll((starting_after) =>
        this.stripe.subscriptions.list({
          customer,
          limit: 100,
          starting_after,
        }),
      );
      for (const { id } of listed) {
        if (known.has(id)) continue;
        known.add(id);
        inScope.push({ scope: "unrecorded", id });
      }
    }

    const subscriptions: CloseResult["subscriptions"] = [];
    for (const { scope, id } of inScope) {
      subscriptions.push({
        id,
        scope,
        status: await this.cancelSubscription(deletionId, id),
      });
    }

    for (const customer of customerIds) {
      const open = await this.listAll((starting_after) =>
        this.stripe.checkout.sessions.list({
          customer,
          status: "open",
          limit: 100,
          starting_after,
        }),
      );
      for (const session of open) {
        await this.stripe.checkout.sessions.expire(session.id);
      }
    }

    // A top-up claimed before the freeze may already be captured at Stripe;
    // nothing else replays it now that debits are refused. Its replay either
    // lands (and is refunded below) or ends; an unknown outcome stays pending.
    const licenseIds = licenses.map((l) => l.id as string);
    for (const licenseId of await this.store.pendingTopUpLicenses(licenseIds)) {
      try {
        await this.topUps.settle(licenseId);
      } catch (error) {
        console.error(
          JSON.stringify({
            message: "organization_deletion_topup_settle_failed",
            organizationId,
            deletionId,
            licenseId,
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      }
    }
    const pendingTopUps = (await this.store.pendingTopUpLicenses(licenseIds))
      .length;

    const lateTopUps = await this.store.autoTopUpsSince(
      organizationId,
      new Date(state.frozenAt),
    );
    for (const topUp of lateTopUps) {
      await this.refundOnce(
        organizationId,
        topUp.paymentIntentId,
        "auto top-up charged after the deletion was confirmed",
      );
    }

    for (const license of licenses) {
      if (license.creditPaymentMethodId) {
        await this.stripe.paymentMethods
          .detach(license.creditPaymentMethodId)
          .catch((error: { code?: string }) => {
            if (error?.code !== "resource_missing") throw error;
          });
      }
    }

    const done =
      subscriptions.every((s) => ENDED.has(s.status)) && pendingTopUps === 0;
    await this.store.saveState({
      ...state,
      closedAt: done ? (state.closedAt ?? new Date()) : state.closedAt,
      stripeCustomerIds: [
        ...new Set([...state.stripeCustomerIds, ...customerIds]),
      ],
      stripeSubscriptionIds: [
        ...new Set([
          ...state.stripeSubscriptionIds,
          ...inScope.map((s) => s.id),
        ]),
      ],
    });

    const result = {
      done,
      subscriptions,
      pendingTopUps,
      refundedTopUps: lateTopUps.length,
    };
    log("organization_deletion_billing_close", {
      organizationId,
      deletionId,
      ...result,
    });
    return result;
  }

  async purge(
    organizationId: string,
    deletionId: string,
  ): Promise<{ purged: true }> {
    const state = await this.store.createState(organizationId, deletionId);
    // Without the close, a renewal could still charge, and once the records
    // are gone nothing would refund it.
    if (!state.closedAt) throw new BillingNotClosedError();
    const licenses = await this.store.licensesOf(organizationId);
    const recorded = await this.store.recordedPaymentRefs(organizationId);
    const customerIds = [
      ...new Set([
        ...state.stripeCustomerIds,
        ...licenses
          .map((l) => l.stripeCustomerId)
          .filter((c): c is string => !!c),
      ]),
    ];
    // The ledger holds credit purchases only; a replay of a subscription's
    // checkout must not read as a payment nobody recorded.
    const subscriptionCheckouts: string[] = [];
    for (const customer of customerIds) {
      const completed = await this.listAll((starting_after) =>
        this.stripe.checkout.sessions.list({
          customer,
          status: "complete",
          limit: 100,
          starting_after,
        }),
      );
      subscriptionCheckouts.push(
        ...completed.filter((c) => c.mode === "subscription").map((c) => c.id),
      );
    }
    await this.store.saveState({
      ...state,
      handledPaymentRefs: [
        ...new Set([
          ...state.handledPaymentRefs,
          ...recorded,
          ...subscriptionCheckouts,
        ]),
      ],
      stripeCustomerIds: customerIds,
      purgedAt: state.purgedAt ?? new Date(),
    });
    await this.store.purgeRecords(
      organizationId,
      licenses.map((l) => l.id as string),
    );
    log("organization_deletion_billing_purged", { organizationId, deletionId });
    return { purged: true };
  }

  /**
   * Handles a Stripe event of a deleting or deleted organization, or says
   * it is not one (false: the normal handlers run). Throws only when a
   * refund failed, so Stripe redelivers and the refund is retried.
   */
  async interceptWebhook(event: Stripe.Event): Promise<boolean> {
    const object = event.data.object as {
      id?: string;
      customer?: string | null;
      subscription?: string | null;
      metadata?: Record<string, string> | null;
      mode?: string;
      payment_status?: string;
      payment_intent?: string | null;
      invoice?: string | null;
    };
    const organizationId = object?.metadata?.organizationId;
    const state = organizationId
      ? await this.store.getState(organizationId)
      : await this.store.findStateByStripeIds({
          customerId: object?.customer ?? undefined,
          subscriptionId:
            object?.subscription ??
            (event.type.startsWith("customer.subscription.")
              ? object?.id
              : undefined),
        });
    if (!state) return false;

    const paid =
      event.type === "checkout.session.completed" &&
      object.payment_status === "paid";
    const meta = {
      organizationId: state.organizationId,
      deletionId: state.deletionId,
      eventType: event.type,
    };

    if (state.purgedAt) {
      const refs = [object.id, object.payment_intent].filter(
        Boolean,
      ) as string[];
      const handled = refs.some((r) => state.handledPaymentRefs.includes(r));
      if (paid && !handled) {
        await this.cancelCheckoutSubscription(state.deletionId, object);
        await this.refundOnce(
          state.organizationId,
          await this.paymentIntentOf(object),
          "charged after the organization was deleted",
        );
      }
      log("deleted_org_stripe_event", {
        ...meta,
        handled,
        refunded: paid && !handled,
      });
      return true;
    }

    // Frozen, records still present: a purchase completed after the freeze
    // is refunded instead of applied; every other event is reconciled by the
    // normal handlers against the records that still exist.
    if (paid) {
      const recorded = await this.store.recordedPaymentRefs(
        state.organizationId,
      );
      if (object.id && recorded.includes(object.id)) return true;
      await this.cancelCheckoutSubscription(state.deletionId, object);
      await this.refundOnce(
        state.organizationId,
        await this.paymentIntentOf(object),
        "paid after the deletion was confirmed",
      );
      log("deleting_org_purchase_refunded", meta);
      return true;
    }
    return false;
  }

  /** Cancels a subscription unless it already ended; returns its status. */
  private async cancelSubscription(
    deletionId: string,
    id: string,
  ): Promise<string> {
    const current = await this.stripe.subscriptions.retrieve(id);
    if (ENDED.has(current.status)) return current.status;
    // Plan terms: no refund for the current period.
    const canceled = await this.stripe.subscriptions.cancel(
      id,
      { prorate: false, invoice_now: false },
      { idempotencyKey: `deletion-cancel:${deletionId}:${id}` },
    );
    return canceled.status;
  }

  private async cancelCheckoutSubscription(
    deletionId: string,
    object: { mode?: string; subscription?: string | null },
  ): Promise<void> {
    if (object.mode === "subscription" && object.subscription) {
      await this.cancelSubscription(deletionId, object.subscription);
    }
  }

  private async listAll<T extends { id: string }>(
    page: (
      startingAfter: string | undefined,
    ) => Promise<{ data: T[]; has_more?: boolean }>,
  ): Promise<T[]> {
    const all: T[] = [];
    let after: string | undefined;
    do {
      const { data, has_more } = await page(after);
      all.push(...data);
      after = has_more && data.length ? data[data.length - 1].id : undefined;
    } while (after);
    return all;
  }

  private async paymentIntentOf(object: {
    payment_intent?: string | null;
    invoice?: string | null;
  }): Promise<string | null> {
    if (object.payment_intent) return object.payment_intent;
    if (object.invoice) {
      const invoice = await this.stripe.invoices.retrieve(object.invoice);
      const pi = (
        invoice as unknown as { payment_intent?: string | { id: string } }
      ).payment_intent;
      return typeof pi === "string" ? pi : (pi?.id ?? null);
    }
    return null;
  }

  /**
   * Refunds a payment exactly once. The row goes in before Stripe is called;
   * a retry first asks Stripe for refunds of the payment, so a refund whose
   * response was lost, even past Stripe's 24-hour idempotency window, is
   * found instead of made twice.
   */
  private async refundOnce(
    organizationId: string,
    paymentIntentId: string | null,
    reason: string,
  ): Promise<void> {
    if (!paymentIntentId) return;
    const existing = await this.store.getRefund(paymentIntentId);
    if (existing?.status === "refunded") return;
    if (!existing) {
      await this.store.insertRefund({
        paymentIntentId,
        organizationId,
        reason,
      });
    }
    const previous = await this.stripe.refunds.list({
      payment_intent: paymentIntentId,
      limit: 1,
    });
    const refund =
      previous.data[0] ??
      (await this.stripe.refunds.create(
        { payment_intent: paymentIntentId },
        { idempotencyKey: `deleted-org-refund:${paymentIntentId}` },
      ));
    await this.store.markRefunded(paymentIntentId, refund.id);
    log("deleted_org_refund", { organizationId, paymentIntentId, reason });
  }
}
