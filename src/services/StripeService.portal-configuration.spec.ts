import "reflect-metadata";

/**
 * Every plan is a price of the same product, and a portal configuration may
 * list one price per product and interval (and one seat minimum per product),
 * so the default configuration cannot let every customer change their
 * quantity. The portal is opened with a configuration built from the
 * customer's live subscriptions. These pin:
 *
 *   · the configuration holds the customer's prices, with each plan's floor;
 *   · colliding prices keep the one of the licence the portal was opened for;
 *   · an existing configuration with the same prices and minimums is reused;
 *   · the session opens with the default configuration on every failure,
 *     including a cached configuration Stripe no longer accepts.
 *
 * Stripe is fully mocked: nothing here reaches the API.
 */
const mockStripe = {
  subscriptionsList: jest.fn(),
  configurationsList: jest.fn(),
  configurationsCreate: jest.fn(),
  portalSessionsCreate: jest.fn(),
};

jest.mock("stripe", () =>
  jest.fn().mockImplementation(() => ({
    subscriptions: { list: mockStripe.subscriptionsList },
    billingPortal: {
      configurations: {
        list: mockStripe.configurationsList,
        create: mockStripe.configurationsCreate,
      },
      sessions: { create: mockStripe.portalSessionsCreate },
    },
  })),
);

// Teams (catalog floor 5) is sold monthly and annually; managed plans are not
// in the catalog (floor 1).
jest.mock("../config/planPricing", () => ({
  getPriceIdForPlan: jest.fn(),
  getPlanTypeByPriceId: jest.fn(),
  listPlanPriceEntries: () => [
    { planType: "teams_byok", priceId: "price_teams_monthly" },
    { planType: "teams_byok_annual", priceId: "price_teams_annual" },
    { planType: "teams_managed", priceId: "price_managed_monthly" },
  ],
}));

const mockLicenseRepo = { findOne: jest.fn() };
jest.mock("../repositories/OrganizationLicenseRepository", () => ({
  OrganizationLicenseRepository: mockLicenseRepo,
}));
jest.mock("../repositories/UserLicenseRepository", () => ({
  UserLicenseRepository: {},
}));
jest.mock("../config/utils/cache", () => ({ clearCacheByPrefix: jest.fn() }));
jest.mock("./KodusNotificationClient", () => ({ KodusNotificationClient: {} }));
jest.mock("./CreditService", () => ({ CreditService: {} }));
jest.mock("./AutoTopUpService", () => ({ AutoTopUpService: {} }));

import { StripeService } from "./StripeService";
import {
  PORTAL_CONFIG_KEY_METADATA,
  PortalConfigurationService,
  minimumSeatsForPrice,
  portalConfigurationKey,
} from "./PortalConfigurationService";

const CUSTOMER = "cus_test";
const PRODUCT = "prod_main";

const price = (
  id: string,
  {
    product = PRODUCT,
    interval = "month",
    active = true,
  }: { product?: string; interval?: string; active?: boolean } = {},
) => ({
  id,
  active,
  product,
  recurring: { interval, interval_count: 1 },
});
const subscription = (
  id: string,
  prices: Array<ReturnType<typeof price>>,
  status = "active",
) => ({
  id,
  status,
  customer: CUSTOMER,
  items: { data: prices.map((p) => ({ price: p })) },
});

/** A list result that is both awaitable and auto-paginated, like Stripe's. */
const listResult = (data: unknown[]) => ({
  then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
    Promise.resolve({ data }).then(resolve, reject),
  async *[Symbol.asyncIterator]() {
    yield* data;
  },
});

const DEFAULT_CONFIG = {
  id: "bpc_default",
  is_default: true,
  metadata: {},
  business_profile: {
    headline: null,
    privacy_policy_url: "https://example.com/privacy",
    terms_of_service_url: null,
  },
  default_return_url: null,
  features: {
    customer_update: { enabled: true, allowed_updates: ["email", "address"] },
    invoice_history: { enabled: true },
    payment_method_update: { enabled: true },
    subscription_cancel: {
      enabled: true,
      mode: "at_period_end",
      proration_behavior: "none",
      cancellation_reason: { enabled: true, options: ["too_expensive", "other"] },
    },
  },
};

let configs: Array<Record<string, any>>;

const setSubscriptions = (...subs: unknown[]) =>
  mockStripe.subscriptionsList.mockResolvedValue({ data: subs });

beforeEach(() => {
  PortalConfigurationService.resetCache();
  jest.spyOn(console, "error").mockImplementation(() => undefined);
  configs = [DEFAULT_CONFIG];
  mockLicenseRepo.findOne.mockResolvedValue({
    stripeCustomerId: CUSTOMER,
    stripeSubscriptionId: "sub_workspace",
  });
  setSubscriptions();
  mockStripe.configurationsList.mockImplementation(
    (params: { is_default?: boolean }) =>
      listResult(
        params.is_default ? configs.filter((c) => c.is_default) : configs,
      ),
  );
  let n = 0;
  mockStripe.configurationsCreate.mockImplementation(async (params) => {
    const created = { id: `bpc_new_${++n}`, ...params };
    configs.push(created);
    return created;
  });
  mockStripe.portalSessionsCreate.mockResolvedValue({ url: "https://portal" });
});

const openPortal = () => StripeService.createCustomerPortalSession("org", "team");
const sessionParams = (i = 0) => mockStripe.portalSessionsCreate.mock.calls[i][0];
const createdProducts = (i = 0) =>
  mockStripe.configurationsCreate.mock.calls[i][0].features.subscription_update
    .products;

describe("plan floor", () => {
  it("takes the minimum from the plan catalog, through the price's plan", () => {
    expect(minimumSeatsForPrice("price_teams_monthly")).toBe(5);
    expect(minimumSeatsForPrice("price_teams_annual")).toBe(5);
    expect(minimumSeatsForPrice("price_managed_monthly")).toBe(1);
    expect(minimumSeatsForPrice("price_unknown")).toBe(1);
  });
});

describe("portal configuration from the customer's subscriptions", () => {
  it("creates a quantity-only configuration with the plan's floor", async () => {
    setSubscriptions(subscription("sub_workspace", [price("price_teams_monthly")]));

    await expect(openPortal()).resolves.toBe("https://portal");

    const created = mockStripe.configurationsCreate.mock.calls[0][0];
    expect(created.features.subscription_update).toEqual({
      enabled: true,
      default_allowed_updates: ["quantity"],
      proration_behavior: "always_invoice",
      products: [
        {
          product: PRODUCT,
          prices: ["price_teams_monthly"],
          adjustable_quantity: { enabled: true, minimum: 5 },
        },
      ],
    });
    expect(created.metadata[PORTAL_CONFIG_KEY_METADATA]).toEqual(expect.any(String));
    expect(sessionParams()).toEqual({
      customer: CUSTOMER,
      return_url: expect.any(String),
      configuration: "bpc_new_1",
    });
  });

  it("uses a floor of 1 for a price that is not a catalog plan's", async () => {
    setSubscriptions(subscription("sub_workspace", [price("price_custom")]));

    await openPortal();

    expect(createdProducts()[0].adjustable_quantity).toEqual({
      enabled: true,
      minimum: 1,
    });
  });

  it("copies the other features from the default configuration", async () => {
    setSubscriptions(subscription("sub_workspace", [price("price_x")]));

    await openPortal();

    const created = mockStripe.configurationsCreate.mock.calls[0][0];
    expect(created.business_profile).toEqual({
      privacy_policy_url: "https://example.com/privacy",
    });
    expect(created.features.customer_update).toEqual(
      DEFAULT_CONFIG.features.customer_update,
    );
    expect(created.features.invoice_history).toEqual({ enabled: true });
    expect(created.features.payment_method_update).toEqual({ enabled: true });
    expect(created.features.subscription_cancel).toEqual(
      DEFAULT_CONFIG.features.subscription_cancel,
    );
  });

  it("puts every live subscription's price in one configuration", async () => {
    setSubscriptions(
      subscription("sub_workspace", [price("price_teams_monthly")]),
      subscription("sub_connection", [price("price_teams_annual", { interval: "year" })]),
      subscription("sub_other_product", [price("price_addon", { product: "prod_addon" })]),
      subscription("sub_gone", [price("price_old", { product: "prod_old" })], "canceled"),
    );

    await openPortal();

    expect(createdProducts()).toEqual([
      {
        product: PRODUCT,
        prices: ["price_teams_monthly", "price_teams_annual"],
        adjustable_quantity: { enabled: true, minimum: 5 },
      },
      {
        product: "prod_addon",
        prices: ["price_addon"],
        adjustable_quantity: { enabled: true, minimum: 1 },
      },
    ]);
  });

  it("keeps the licence's price when two prices share a product and interval", async () => {
    // The licence's subscription is listed last: it still wins.
    setSubscriptions(
      subscription("sub_connection", [price("price_managed_monthly")]),
      subscription("sub_workspace", [price("price_teams_monthly")]),
    );

    await openPortal();

    expect(createdProducts()).toEqual([
      {
        product: PRODUCT,
        prices: ["price_teams_monthly"],
        adjustable_quantity: { enabled: true, minimum: 5 },
      },
    ]);
  });

  it("leaves out a price of the same product whose floor differs", async () => {
    setSubscriptions(
      subscription("sub_workspace", [price("price_managed_monthly")]),
      subscription("sub_connection", [price("price_teams_annual", { interval: "year" })]),
    );

    await openPortal();

    expect(createdProducts()).toEqual([
      {
        product: PRODUCT,
        prices: ["price_managed_monthly"],
        adjustable_quantity: { enabled: true, minimum: 1 },
      },
    ]);
  });

  it("caps the configuration at Stripe's 10 products", async () => {
    setSubscriptions(
      ...Array.from({ length: 12 }, (_, i) =>
        subscription(`sub_${i}`, [price(`price_${i}`, { product: `prod_${i}` })]),
      ),
    );

    await openPortal();

    expect(createdProducts()).toHaveLength(10);
  });

  it("reuses a configuration with the same prices and minimums", async () => {
    setSubscriptions(subscription("sub_workspace", [price("price_teams_monthly")]));
    await openPortal();
    const key =
      mockStripe.configurationsCreate.mock.calls[0][0].metadata[PORTAL_CONFIG_KEY_METADATA];

    PortalConfigurationService.resetCache();
    mockStripe.configurationsCreate.mockClear();
    await openPortal();

    expect(mockStripe.configurationsCreate).not.toHaveBeenCalled();
    expect(sessionParams(1).configuration).toBe("bpc_new_1");
    expect(configs.filter((c) => c.metadata[PORTAL_CONFIG_KEY_METADATA] === key)).toHaveLength(1);
  });

  it("does not reuse a configuration of the same price with another minimum", async () => {
    // Same price with a floor of 1, as built before the plan floor.
    configs.push({
      id: "bpc_old",
      metadata: {
        [PORTAL_CONFIG_KEY_METADATA]: portalConfigurationKey([
          { id: "price_teams_monthly", product: PRODUCT, interval: "1/month", minimum: 1 },
        ]),
      },
    });
    setSubscriptions(subscription("sub_workspace", [price("price_teams_monthly")]));

    await openPortal();

    expect(mockStripe.configurationsCreate).toHaveBeenCalledTimes(1);
    expect(sessionParams().configuration).toBe("bpc_new_1");
  });

  it("gives a different price set a different configuration", async () => {
    setSubscriptions(subscription("sub_workspace", [price("price_teams_monthly")]));
    await openPortal();
    setSubscriptions(
      subscription("sub_workspace", [price("price_teams_monthly")]),
      subscription("sub_connection", [price("price_addon", { product: "prod_addon" })]),
    );
    await openPortal();

    expect(sessionParams(0).configuration).toBe("bpc_new_1");
    expect(sessionParams(1).configuration).toBe("bpc_new_2");
  });

  it("resolves each price set once per process", async () => {
    setSubscriptions(subscription("sub_workspace", [price("price_x")]));

    await Promise.all([openPortal(), openPortal()]);
    await openPortal();

    expect(mockStripe.configurationsCreate).toHaveBeenCalledTimes(1);
    expect(
      mockStripe.configurationsList.mock.calls.filter((c) => !c[0].is_default),
    ).toHaveLength(1);
    for (const [params] of mockStripe.portalSessionsCreate.mock.calls) {
      expect(params.configuration).toBe("bpc_new_1");
    }
  });

  it("mirrors sane defaults when the default configuration cannot be read", async () => {
    setSubscriptions(subscription("sub_workspace", [price("price_x")]));
    mockStripe.configurationsList.mockImplementation((params) =>
      params.is_default
        ? { then: (_: unknown, reject: (e: unknown) => unknown) => reject(new Error("boom")) }
        : listResult(configs),
    );

    await openPortal();

    expect(
      mockStripe.configurationsCreate.mock.calls[0][0].features.subscription_cancel,
    ).toEqual({ enabled: true, mode: "at_period_end", proration_behavior: "none" });
    expect(sessionParams().configuration).toBe("bpc_new_1");
  });
});

describe("portal falls back to the default configuration", () => {
  const expectDefaultSession = (i = 0) => {
    expect(sessionParams(i)).toEqual({
      customer: CUSTOMER,
      return_url: expect.any(String),
    });
  };

  it("when the customer has no live subscription", async () => {
    setSubscriptions(subscription("sub_workspace", [price("price_x")], "canceled"));

    await expect(openPortal()).resolves.toBe("https://portal");
    expectDefaultSession();
    expect(mockStripe.configurationsCreate).not.toHaveBeenCalled();
  });

  it("when every price is inactive (archived or inline)", async () => {
    setSubscriptions(
      subscription("sub_workspace", [price("price_x", { active: false })]),
    );

    await openPortal();
    expectDefaultSession();
    expect(mockStripe.configurationsCreate).not.toHaveBeenCalled();
  });

  it("when listing subscriptions fails", async () => {
    mockStripe.subscriptionsList.mockRejectedValue(new Error("boom"));

    await openPortal();
    expectDefaultSession();
  });

  it("when listing configurations fails", async () => {
    setSubscriptions(subscription("sub_workspace", [price("price_x")]));
    mockStripe.configurationsList.mockImplementation(() => ({
      async *[Symbol.asyncIterator]() {
        throw new Error("boom");
      },
    }));

    await openPortal();
    expectDefaultSession();
  });

  it("when Stripe rejects the new configuration, and retries next time", async () => {
    setSubscriptions(subscription("sub_workspace", [price("price_x")]));
    mockStripe.configurationsCreate.mockRejectedValueOnce(
      new Error("price not allowed"),
    );

    await openPortal();
    expectDefaultSession();

    await openPortal();
    expect(sessionParams(1).configuration).toBe("bpc_new_1");
  });

  it("when Stripe rejects a cached configuration, and forgets it", async () => {
    setSubscriptions(subscription("sub_workspace", [price("price_x")]));
    await openPortal();
    expect(sessionParams(0).configuration).toBe("bpc_new_1");

    // Deactivated in Stripe since: no longer listed, sessions refuse it.
    configs = configs.filter((c) => c.id !== "bpc_new_1");
    mockStripe.portalSessionsCreate.mockImplementation(async (params) => {
      if (params.configuration === "bpc_new_1") throw new Error("inactive");
      return { url: "https://portal" };
    });

    await expect(openPortal()).resolves.toBe("https://portal");
    expect(sessionParams(1).configuration).toBe("bpc_new_1");
    expectDefaultSession(2);

    await openPortal();
    expect(sessionParams(3).configuration).toBe("bpc_new_2");
  });
});
