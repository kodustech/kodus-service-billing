import "reflect-metadata";

/**
 * Every plan is a price of the same product, and a portal configuration may
 * list only one price per product and interval, so the default configuration
 * cannot let every customer change their quantity. Each price gets its own
 * configuration, tagged with its price id and reused. These pin:
 *
 *   · the configuration matches the price of the customer's subscription;
 *   · an existing tagged configuration is reused, and cached per process;
 *   · the session opens with the default configuration on every failure.
 *
 * Stripe is fully mocked: nothing here reaches the API.
 */
const mockStripe = {
  subscriptionsRetrieve: jest.fn(),
  subscriptionsList: jest.fn(),
  configurationsList: jest.fn(),
  configurationsCreate: jest.fn(),
  portalSessionsCreate: jest.fn(),
};

jest.mock("stripe", () =>
  jest.fn().mockImplementation(() => ({
    subscriptions: {
      retrieve: mockStripe.subscriptionsRetrieve,
      list: mockStripe.subscriptionsList,
    },
    billingPortal: {
      configurations: {
        list: mockStripe.configurationsList,
        create: mockStripe.configurationsCreate,
      },
      sessions: { create: mockStripe.portalSessionsCreate },
    },
  })),
);

const mockLicenseRepo = { findOne: jest.fn() };
jest.mock("../repositories/OrganizationLicenseRepository", () => ({
  OrganizationLicenseRepository: mockLicenseRepo,
}));
jest.mock("../config/utils/cache", () => ({ clearCacheByPrefix: jest.fn() }));
jest.mock("./KodusNotificationClient", () => ({ KodusNotificationClient: {} }));
jest.mock("./CreditService", () => ({ CreditService: {} }));
jest.mock("./AutoTopUpService", () => ({ AutoTopUpService: {} }));

import {
  PORTAL_CONFIG_PRICE_METADATA,
  StripeService,
} from "./StripeService";

const CUSTOMER = "cus_test";
const SUBSCRIPTION = "sub_test";
const PRODUCT = "prod_test";

const price = (id: string, active = true) => ({ id, active, product: PRODUCT });
const subscription = (
  priceObj: ReturnType<typeof price>,
  status = "active",
  id = SUBSCRIPTION,
) => ({ id, status, customer: CUSTOMER, items: { data: [{ price: priceObj }] } });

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

/** Configurations on the account: the default plus any tagged ones. */
let configs: Array<Record<string, any>>;

beforeEach(() => {
  StripeService.resetPortalConfigurationCache();
  jest.spyOn(console, "error").mockImplementation(() => undefined);
  configs = [DEFAULT_CONFIG];
  mockLicenseRepo.findOne.mockResolvedValue({
    stripeCustomerId: CUSTOMER,
    stripeSubscriptionId: SUBSCRIPTION,
  });
  mockStripe.subscriptionsList.mockResolvedValue({ data: [] });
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
const sessionParams = () => mockStripe.portalSessionsCreate.mock.calls[0][0];

describe("portal configuration per price", () => {
  it("creates a quantity-only configuration for the subscription's price", async () => {
    mockStripe.subscriptionsRetrieve.mockResolvedValue(
      subscription(price("price_teams_monthly")),
    );

    await expect(openPortal()).resolves.toBe("https://portal");

    const created = mockStripe.configurationsCreate.mock.calls[0][0];
    expect(created.metadata).toEqual({
      [PORTAL_CONFIG_PRICE_METADATA]: "price_teams_monthly",
    });
    expect(created.features.subscription_update).toEqual({
      enabled: true,
      default_allowed_updates: ["quantity"],
      proration_behavior: "always_invoice",
      products: [
        {
          product: PRODUCT,
          prices: ["price_teams_monthly"],
          adjustable_quantity: { enabled: true, minimum: 1 },
        },
      ],
    });
    expect(sessionParams()).toEqual({
      customer: CUSTOMER,
      return_url: expect.any(String),
      configuration: "bpc_new_1",
    });
  });

  it("copies the other features from the default configuration", async () => {
    mockStripe.subscriptionsRetrieve.mockResolvedValue(
      subscription(price("price_x")),
    );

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

  it("gives different prices of the same product different configurations", async () => {
    mockStripe.subscriptionsRetrieve.mockResolvedValueOnce(
      subscription(price("price_monthly")),
    );
    await openPortal();
    mockStripe.subscriptionsRetrieve.mockResolvedValueOnce(
      subscription(price("price_annual")),
    );
    await openPortal();

    const [a, b] = mockStripe.portalSessionsCreate.mock.calls.map(
      (c) => c[0].configuration,
    );
    expect(a).toBe("bpc_new_1");
    expect(b).toBe("bpc_new_2");
    expect(
      mockStripe.configurationsCreate.mock.calls.map(
        (c) => c[0].features.subscription_update.products[0].prices,
      ),
    ).toEqual([["price_monthly"], ["price_annual"]]);
  });

  it("reuses a configuration already tagged with the price", async () => {
    configs.push({ id: "bpc_existing", metadata: { [PORTAL_CONFIG_PRICE_METADATA]: "price_x" } });
    mockStripe.subscriptionsRetrieve.mockResolvedValue(
      subscription(price("price_x")),
    );

    await openPortal();

    expect(mockStripe.configurationsCreate).not.toHaveBeenCalled();
    expect(sessionParams().configuration).toBe("bpc_existing");
  });

  it("resolves each price once per process", async () => {
    mockStripe.subscriptionsRetrieve.mockResolvedValue(
      subscription(price("price_x")),
    );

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

  it("finds the customer's live subscription when the licence has none", async () => {
    mockLicenseRepo.findOne.mockResolvedValue({ stripeCustomerId: CUSTOMER });
    mockStripe.subscriptionsList.mockResolvedValue({
      data: [
        subscription(price("price_old"), "canceled", "sub_old"),
        subscription(price("price_live"), "past_due", "sub_live"),
      ],
    });

    await openPortal();

    expect(mockStripe.subscriptionsRetrieve).not.toHaveBeenCalled();
    expect(
      mockStripe.configurationsCreate.mock.calls[0][0].metadata,
    ).toEqual({ [PORTAL_CONFIG_PRICE_METADATA]: "price_live" });
  });

  it("falls back to the customer's other subscriptions when the licence's is canceled", async () => {
    mockStripe.subscriptionsRetrieve.mockResolvedValue(
      subscription(price("price_old"), "canceled"),
    );
    mockStripe.subscriptionsList.mockResolvedValue({
      data: [subscription(price("price_live"), "trialing", "sub_live")],
    });

    await openPortal();

    expect(sessionParams().configuration).toBe("bpc_new_1");
    expect(
      mockStripe.configurationsCreate.mock.calls[0][0].metadata,
    ).toEqual({ [PORTAL_CONFIG_PRICE_METADATA]: "price_live" });
  });

  it("mirrors sane defaults when the default configuration cannot be read", async () => {
    mockStripe.subscriptionsRetrieve.mockResolvedValue(
      subscription(price("price_x")),
    );
    mockStripe.configurationsList.mockImplementation((params) =>
      params.is_default
        ? { then: (_: unknown, reject: (e: unknown) => unknown) => reject(new Error("boom")) }
        : listResult(configs),
    );

    await openPortal();

    const created = mockStripe.configurationsCreate.mock.calls[0][0];
    expect(created.features.subscription_cancel).toEqual({
      enabled: true,
      mode: "at_period_end",
      proration_behavior: "none",
    });
    expect(sessionParams().configuration).toBe("bpc_new_1");
  });
});

describe("portal falls back to the default configuration", () => {
  const expectDefaultSession = () => {
    expect(sessionParams()).toEqual({
      customer: CUSTOMER,
      return_url: expect.any(String),
    });
  };

  it("when the customer has no live subscription", async () => {
    mockLicenseRepo.findOne.mockResolvedValue({ stripeCustomerId: CUSTOMER });
    mockStripe.subscriptionsList.mockResolvedValue({
      data: [subscription(price("price_x"), "canceled")],
    });

    await expect(openPortal()).resolves.toBe("https://portal");
    expectDefaultSession();
    expect(mockStripe.configurationsCreate).not.toHaveBeenCalled();
  });

  it("when the licence's subscription belongs to another customer", async () => {
    mockStripe.subscriptionsRetrieve.mockResolvedValue({
      ...subscription(price("price_x")),
      customer: "cus_other",
    });

    await openPortal();
    expectDefaultSession();
  });

  it("when the price is inactive (archived or inline)", async () => {
    mockStripe.subscriptionsRetrieve.mockResolvedValue(
      subscription(price("price_x", false)),
    );

    await openPortal();
    expectDefaultSession();
    expect(mockStripe.configurationsCreate).not.toHaveBeenCalled();
  });

  it("when reading the subscription fails", async () => {
    mockStripe.subscriptionsRetrieve.mockRejectedValue(new Error("boom"));

    await openPortal();
    expectDefaultSession();
  });

  it("when listing configurations fails", async () => {
    mockStripe.subscriptionsRetrieve.mockResolvedValue(
      subscription(price("price_x")),
    );
    mockStripe.configurationsList.mockImplementation(() => ({
      async *[Symbol.asyncIterator]() {
        throw new Error("boom");
      },
    }));

    await openPortal();
    expectDefaultSession();
  });

  it("when Stripe rejects the new configuration, and retries next time", async () => {
    mockStripe.subscriptionsRetrieve.mockResolvedValue(
      subscription(price("price_x")),
    );
    mockStripe.configurationsCreate.mockRejectedValueOnce(
      new Error("price not allowed"),
    );

    await openPortal();
    expectDefaultSession();

    await openPortal();
    expect(mockStripe.portalSessionsCreate.mock.calls[1][0].configuration).toBe(
      "bpc_new_1",
    );
  });
});
