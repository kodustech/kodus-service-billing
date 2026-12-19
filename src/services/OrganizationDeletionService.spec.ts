import "reflect-metadata";

import {
  BillingNotClosedError,
  OrganizationDeletingError,
  OrganizationDeletionService,
  type DeletionStore,
} from "./OrganizationDeletionService";

/** An in-memory store with the semantics the TypeORM one has. */
function makeStore(seed: {
  licenses?: any[];
  connections?: any[];
  /** Licenses with a reserved top-up, before and after a settle. */
  pendingTopUpLicenses?: string[];
  autoTopUps?: Array<{ paymentIntentId: string; createdAt: Date }>;
  recorded?: string[];
}) {
  const states = new Map<string, any>();
  const refunds = new Map<string, any>();
  const purged: string[] = [];
  const store: DeletionStore = {
    getState: async (organizationId) => states.get(organizationId) ?? null,
    createState: async (organizationId, deletionId) => {
      if (!states.has(organizationId)) {
        states.set(organizationId, {
          organizationId,
          deletionId,
          frozenAt: new Date(),
          closedAt: null,
          purgedAt: null,
          stripeCustomerIds: [],
          stripeSubscriptionIds: [],
          handledPaymentRefs: [],
        });
      }
      return states.get(organizationId);
    },
    saveState: async (state) => {
      states.set(state.organizationId, { ...state });
    },
    findStateByStripeIds: async ({ customerId, subscriptionId }) =>
      [...states.values()].find(
        (s) =>
          (customerId && s.stripeCustomerIds.includes(customerId)) ||
          (subscriptionId && s.stripeSubscriptionIds.includes(subscriptionId)),
      ) ?? null,
    licensesOf: async () => seed.licenses ?? [],
    connectionLicensesOf: async () => seed.connections ?? [],
    pendingTopUpLicenses: async () => [...(seed.pendingTopUpLicenses ?? [])],
    autoTopUpsSince: async (_org, since) =>
      (seed.autoTopUps ?? []).filter((t) => t.createdAt >= since),
    recordedPaymentRefs: async () => seed.recorded ?? [],
    purgeRecords: async (organizationId) => {
      purged.push(organizationId);
    },
    getRefund: async (pi) => refunds.get(pi) ?? null,
    insertRefund: async (row) => {
      if (!refunds.has(row.paymentIntentId))
        refunds.set(row.paymentIntentId, { ...row });
    },
    markRefunded: async (pi, refundId) => {
      refunds.set(pi, { ...refunds.get(pi), status: "refunded", refundId });
    },
  };
  return { store, states, refunds, purged };
}

function makeStripe(opts: {
  subscriptions?: Record<string, string>;
  /** Subscriptions Stripe lists per customer, whether billing recorded them or not. */
  customerSubscriptions?: Record<string, string[]>;
  completedSessions?: Array<{
    id: string;
    mode: string;
    payment_intent?: string | null;
  }>;
  openSessions?: string[];
  existingRefunds?: Record<string, string>;
  failRefundCreateOnce?: boolean;
}) {
  const statuses = { ...(opts.subscriptions ?? {}) };
  let failNext = !!opts.failRefundCreateOnce;
  const created: string[] = [];
  const refundsByPi: Record<string, string[]> = Object.fromEntries(
    Object.entries(opts.existingRefunds ?? {}).map(([pi, id]) => [pi, [id]]),
  );
  const stripe = {
    subscriptions: {
      retrieve: jest.fn(async (id: string) => ({ id, status: statuses[id] })),
      list: jest.fn(async ({ customer }: any) => ({
        data: (opts.customerSubscriptions?.[customer] ?? [])
          .filter((id) => statuses[id] !== "canceled")
          .map((id) => ({ id, status: statuses[id] })),
      })),
      cancel: jest.fn(async (id: string) => {
        statuses[id] = "canceled";
        return { id, status: "canceled" };
      }),
    },
    checkout: {
      sessions: {
        list: jest.fn(async ({ status }: any) => ({
          data:
            status === "complete"
              ? (opts.completedSessions ?? [])
              : (opts.openSessions ?? []).map((id) => ({ id })),
        })),
        expire: jest.fn(async (id: string) => ({ id, status: "expired" })),
      },
    },
    paymentMethods: { detach: jest.fn(async () => ({})) },
    invoices: {
      retrieve: jest.fn(async () => ({ payment_intent: "pi_sub_first" })),
    },
    refunds: {
      list: jest.fn(async ({ payment_intent }: any) => ({
        data: (refundsByPi[payment_intent] ?? []).map((id) => ({ id })),
      })),
      create: jest.fn(async ({ payment_intent }: any) => {
        const id = `re_${payment_intent}`;
        // The refund is created at Stripe, then the response is lost.
        refundsByPi[payment_intent] = [
          ...(refundsByPi[payment_intent] ?? []),
          id,
        ];
        created.push(payment_intent);
        if (failNext) {
          failNext = false;
          throw new Error("socket hang up");
        }
        return { id };
      }),
    },
  };
  return { stripe, statuses, created };
}

const noTopUps = { settle: async () => undefined };

const ORG = "org-1";
const DEL = "11111111-1111-1111-1111-111111111111";

describe("OrganizationDeletionService", () => {
  const silence = jest
    .spyOn(console, "log")
    .mockImplementation(() => undefined);
  afterAll(() => silence.mockRestore());

  describe("freeze", () => {
    it("freezes once per deletion and then refuses purchases and debits", async () => {
      const { store, states } = makeStore({});
      const service = new OrganizationDeletionService(
        makeStripe({}).stripe as any,
        store,
        noTopUps,
      );

      await expect(service.freeze(ORG, DEL)).resolves.toEqual({ frozen: true });
      const first = states.get(ORG).frozenAt;
      await expect(service.freeze(ORG, DEL)).resolves.toEqual({ frozen: true });

      expect(states.get(ORG).frozenAt).toBe(first);
      await expect(service.assertNotFrozen(ORG)).rejects.toBeInstanceOf(
        OrganizationDeletingError,
      );
      await expect(
        service.assertNotFrozen("org-live"),
      ).resolves.toBeUndefined();
      await expect(service.isFrozen(ORG)).resolves.toBe(true);
      await expect(service.isFrozen("org-live")).resolves.toBe(false);
      await expect(service.isFrozen(undefined)).resolves.toBe(false);
    });
  });

  describe("close", () => {
    const licenses = [
      {
        id: "lic-1",
        stripeSubscriptionId: "sub_ws",
        stripeCustomerId: "cus_1",
        creditPaymentMethodId: "pm_1",
      },
    ];
    const connections = [{ id: "cl-1", stripeSubscriptionId: "sub_conn" }];

    it("cancels the workspace's and every connection's subscription, expires checkouts, and reports done", async () => {
      const { store, states } = makeStore({ licenses, connections });
      const { stripe } = makeStripe({
        subscriptions: { sub_ws: "active", sub_conn: "active" },
        openSessions: ["cs_open"],
      });
      const service = new OrganizationDeletionService(
        stripe as any,
        store,
        noTopUps,
      );
      await service.freeze(ORG, DEL);

      const result = await service.close(ORG, DEL);

      expect(stripe.subscriptions.cancel.mock.calls.map((c) => c[0])).toEqual([
        "sub_ws",
        "sub_conn",
      ]);
      expect(stripe.subscriptions.cancel).toHaveBeenCalledWith(
        "sub_ws",
        { prorate: false, invoice_now: false },
        { idempotencyKey: `deletion-cancel:${DEL}:sub_ws` },
      );
      expect(stripe.checkout.sessions.expire).toHaveBeenCalledWith("cs_open");
      expect(stripe.paymentMethods.detach).toHaveBeenCalledWith("pm_1");
      expect(result).toEqual({
        done: true,
        subscriptions: [
          { id: "sub_ws", scope: "workspace", status: "canceled" },
          { id: "sub_conn", scope: "connection", status: "canceled" },
        ],
        pendingTopUps: 0,
        refundedTopUps: 0,
      });
      expect(states.get(ORG)).toMatchObject({
        stripeCustomerIds: ["cus_1"],
        stripeSubscriptionIds: ["sub_ws", "sub_conn"],
      });
      expect(states.get(ORG).closedAt).toBeInstanceOf(Date);
    });

    it("cancels a live subscription Stripe lists for the customer that billing never recorded", async () => {
      const { store, states } = makeStore({ licenses, connections });
      const { stripe } = makeStripe({
        subscriptions: {
          sub_ws: "active",
          sub_conn: "active",
          sub_lost: "active",
        },
        customerSubscriptions: { cus_1: ["sub_ws", "sub_lost"] },
      });
      const service = new OrganizationDeletionService(
        stripe as any,
        store,
        noTopUps,
      );
      await service.freeze(ORG, DEL);

      const result = await service.close(ORG, DEL);

      expect(stripe.subscriptions.cancel.mock.calls.map((c) => c[0])).toEqual([
        "sub_ws",
        "sub_conn",
        "sub_lost",
      ]);
      expect(result.subscriptions).toContainEqual({
        id: "sub_lost",
        scope: "unrecorded",
        status: "canceled",
      });
      expect(result.done).toBe(true);
      expect(states.get(ORG).stripeSubscriptionIds).toContain("sub_lost");
    });

    it("settles an in-flight auto top-up, then refunds what it charged after the freeze", async () => {
      const seed = {
        licenses,
        connections,
        pendingTopUpLicenses: ["lic-1"],
        autoTopUps: [] as Array<{ paymentIntentId: string; createdAt: Date }>,
      };
      const { store } = makeStore(seed);
      const { stripe, created } = makeStripe({
        subscriptions: { sub_ws: "active", sub_conn: "active" },
      });
      const order: string[] = [];
      stripe.paymentMethods.detach.mockImplementation(async () => {
        order.push("detach");
        return {};
      });
      // The replay of the attempt Stripe may already have captured: it
      // lands, credits the ledger and frees its reservation.
      const settle = jest.fn(async (licenseId: string) => {
        order.push(`settle:${licenseId}`);
        seed.pendingTopUpLicenses = [];
        seed.autoTopUps.push({
          paymentIntentId: "pi_inflight",
          createdAt: new Date(),
        });
      });
      const service = new OrganizationDeletionService(stripe as any, store, {
        settle,
      });
      await service.freeze(ORG, DEL);

      const result = await service.close(ORG, DEL);

      expect(settle).toHaveBeenCalledWith("lic-1");
      expect(order).toEqual(["settle:lic-1", "detach"]);
      expect(result).toMatchObject({
        done: true,
        pendingTopUps: 0,
        refundedTopUps: 1,
      });
      expect(created).toEqual(["pi_inflight"]);
    });

    it("is not done while an auto top-up stays unsettled, and a failing settle does not stop the close", async () => {
      const { store } = makeStore({
        licenses,
        connections,
        pendingTopUpLicenses: ["lic-1"],
      });
      const { stripe } = makeStripe({
        subscriptions: { sub_ws: "active", sub_conn: "active" },
      });
      const settle = jest.fn(async () => {
        throw new Error("stripe timeout");
      });
      const errors = jest
        .spyOn(console, "error")
        .mockImplementation(() => undefined);
      const service = new OrganizationDeletionService(stripe as any, store, {
        settle,
      });
      await service.freeze(ORG, DEL);

      await expect(service.close(ORG, DEL)).resolves.toMatchObject({
        done: false,
        pendingTopUps: 1,
      });
      expect(stripe.subscriptions.cancel).toHaveBeenCalledTimes(2);
      expect(errors).toHaveBeenCalled();
      errors.mockRestore();
    });

    it("refunds, once, an auto top-up charged after the owner confirmed", async () => {
      const { store, states } = makeStore({
        licenses,
        connections,
        autoTopUps: [
          {
            paymentIntentId: "pi_late",
            createdAt: new Date(Date.now() + 1000),
          },
        ],
      });
      const { stripe, created } = makeStripe({
        subscriptions: { sub_ws: "active", sub_conn: "active" },
      });
      const service = new OrganizationDeletionService(
        stripe as any,
        store,
        noTopUps,
      );
      await service.freeze(ORG, DEL);
      states.get(ORG).frozenAt = new Date(Date.now() - 1000);

      const first = await service.close(ORG, DEL);
      const again = await service.close(ORG, DEL);

      expect(first.refundedTopUps).toBe(1);
      expect(again.refundedTopUps).toBe(1);
      expect(created).toEqual(["pi_late"]);
    });
  });

  describe("purge and the tombstone", () => {
    it("deletes the records and keeps only ids for late events", async () => {
      const { store, states, purged } = makeStore({
        licenses: [
          {
            id: "lic-1",
            stripeSubscriptionId: "sub_ws",
            stripeCustomerId: "cus_1",
          },
        ],
        recorded: ["cs_paid", "pi_paid"],
      });
      const { stripe } = makeStripe({ subscriptions: { sub_ws: "canceled" } });
      const service = new OrganizationDeletionService(
        stripe as any,
        store,
        noTopUps,
      );
      await service.freeze(ORG, DEL);
      await service.close(ORG, DEL);

      await service.purge(ORG, DEL);
      await service.purge(ORG, DEL);

      expect(purged).toEqual([ORG, ORG]);
      expect(states.get(ORG)).toMatchObject({
        handledPaymentRefs: ["cs_paid", "pi_paid"],
        stripeCustomerIds: ["cus_1"],
      });
      expect(states.get(ORG).purgedAt).toBeInstanceOf(Date);
    });

    it("records the customers' completed subscription checkouts, which the ledger never holds", async () => {
      const { store, states } = makeStore({
        licenses: [
          {
            id: "lic-1",
            stripeSubscriptionId: "sub_ws",
            stripeCustomerId: "cus_1",
          },
        ],
        recorded: ["cs_pack", "pi_pack"],
      });
      const { stripe } = makeStripe({
        subscriptions: { sub_ws: "canceled" },
        completedSessions: [
          { id: "cs_sub", mode: "subscription", payment_intent: null },
          { id: "cs_pack", mode: "payment", payment_intent: "pi_pack" },
        ],
      });
      const service = new OrganizationDeletionService(
        stripe as any,
        store,
        noTopUps,
      );
      await service.freeze(ORG, DEL);
      await service.close(ORG, DEL);

      await service.purge(ORG, DEL);

      expect(stripe.checkout.sessions.list).toHaveBeenCalledWith(
        expect.objectContaining({ customer: "cus_1", status: "complete" }),
      );
      expect(states.get(ORG).handledPaymentRefs).toEqual([
        "cs_pack",
        "pi_pack",
        "cs_sub",
      ]);
    });

    it("refuses to purge while a subscription may still renew", async () => {
      const { store, purged } = makeStore({
        licenses: [
          {
            id: "lic-1",
            stripeSubscriptionId: "sub_ws",
            stripeCustomerId: "cus_1",
          },
        ],
        pendingTopUpLicenses: ["lic-1"],
      });
      const { stripe } = makeStripe({ subscriptions: { sub_ws: "active" } });
      const service = new OrganizationDeletionService(
        stripe as any,
        store,
        noTopUps,
      );
      await service.freeze(ORG, DEL);
      await service.close(ORG, DEL);

      await expect(service.purge(ORG, DEL)).rejects.toBeInstanceOf(
        BillingNotClosedError,
      );
      expect(purged).toEqual([]);
    });
  });

  describe("webhook", () => {
    const purgedState = async (stripe: any, store: DeletionStore) => {
      const service = new OrganizationDeletionService(stripe, store, noTopUps);
      await service.freeze(ORG, DEL);
      await service.close(ORG, DEL);
      await service.purge(ORG, DEL);
      return service;
    };
    const paidCheckout = (session: string, pi: string) =>
      ({
        type: "checkout.session.completed",
        data: {
          object: {
            id: session,
            mode: "payment",
            payment_status: "paid",
            payment_intent: pi,
            customer: "cus_1",
            metadata: { organizationId: ORG, kind: "credit_pack" },
          },
        },
      }) as any;
    const seed = {
      licenses: [
        { id: "lic-1", stripeSubscriptionId: null, stripeCustomerId: "cus_1" },
      ],
      recorded: ["cs_paid", "pi_paid"],
    };

    it("leaves a live organization's events to the normal handlers", async () => {
      const { store } = makeStore({});
      const service = new OrganizationDeletionService(
        makeStripe({}).stripe as any,
        store,
        noTopUps,
      );
      await expect(
        service.interceptWebhook(paidCheckout("cs_x", "pi_x")),
      ).resolves.toBe(false);
    });

    it("acks a replay of a payment handled before the purge, with no write and no Stripe call", async () => {
      const { store, refunds } = makeStore(seed);
      const { stripe } = makeStripe({});
      const service = await purgedState(stripe, store);

      await expect(
        service.interceptWebhook(paidCheckout("cs_paid", "pi_paid")),
      ).resolves.toBe(true);
      expect(stripe.refunds.create).not.toHaveBeenCalled();
      expect(refunds.size).toBe(0);
    });

    it("refunds a new charge after the purge exactly once, even when the refund response was lost", async () => {
      const { store, refunds } = makeStore(seed);
      const { stripe, created } = makeStripe({ failRefundCreateOnce: true });
      const service = await purgedState(stripe, store);
      const event = paidCheckout("cs_new", "pi_new");

      await expect(service.interceptWebhook(event)).rejects.toThrow(
        "socket hang up",
      );
      await expect(service.interceptWebhook(event)).resolves.toBe(true);
      await expect(service.interceptWebhook(event)).resolves.toBe(true);

      expect(created).toEqual(["pi_new"]);
      expect(refunds.get("pi_new")).toMatchObject({ status: "refunded" });
    });

    it("after the purge, cancels the subscription of a new paid subscription checkout and refunds it", async () => {
      const { store } = makeStore(seed);
      const { stripe, created } = makeStripe({
        subscriptions: { sub_new: "active" },
      });
      const service = await purgedState(stripe, store);

      await expect(
        service.interceptWebhook({
          type: "checkout.session.completed",
          data: {
            object: {
              id: "cs_sub_new",
              mode: "subscription",
              payment_status: "paid",
              subscription: "sub_new",
              invoice: "in_1",
              customer: "cus_1",
              metadata: { organizationId: ORG },
            },
          },
        } as any),
      ).resolves.toBe(true);

      expect(stripe.subscriptions.cancel).toHaveBeenCalledWith(
        "sub_new",
        { prorate: false, invoice_now: false },
        { idempotencyKey: `deletion-cancel:${DEL}:sub_new` },
      );
      expect(created).toEqual(["pi_sub_first"]);
    });

    it("finds a deleted organization by its Stripe customer when the event has no metadata", async () => {
      const { store } = makeStore(seed);
      const { stripe } = makeStripe({});
      const service = await purgedState(stripe, store);

      await expect(
        service.interceptWebhook({
          type: "customer.subscription.updated",
          data: {
            object: { id: "sub_other", customer: "cus_1", metadata: {} },
          },
        } as any),
      ).resolves.toBe(true);
    });

    it("while frozen, refunds a credit pack paid after the freeze instead of crediting it", async () => {
      const { store } = makeStore({ licenses: seed.licenses });
      const { stripe, created } = makeStripe({});
      const service = new OrganizationDeletionService(
        stripe as any,
        store,
        noTopUps,
      );
      await service.freeze(ORG, DEL);

      await expect(
        service.interceptWebhook(paidCheckout("cs_late", "pi_late")),
      ).resolves.toBe(true);
      expect(created).toEqual(["pi_late"]);
    });

    it("while frozen, leaves subscription updates to the normal handlers, which still have the records", async () => {
      const { store } = makeStore({ licenses: seed.licenses });
      const service = new OrganizationDeletionService(
        makeStripe({}).stripe as any,
        store,
        noTopUps,
      );
      await service.freeze(ORG, DEL);

      await expect(
        service.interceptWebhook({
          type: "customer.subscription.deleted",
          data: {
            object: {
              id: "sub_ws",
              customer: "cus_1",
              metadata: { organizationId: ORG },
            },
          },
        } as any),
      ).resolves.toBe(false);
    });
  });
});
