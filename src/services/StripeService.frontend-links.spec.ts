import "reflect-metadata";

/**
 * Every link to apps/web is built from FRONTEND_URL, which may be the bare web
 * origin or end in `/setup`. Both must land on the same pages.
 */
const checkouts: Array<Record<string, any>> = [];
const portals: Array<Record<string, any>> = [];

jest.mock("stripe", () =>
  jest.fn().mockImplementation(() => ({
    checkout: {
      sessions: {
        create: jest.fn(async (args: Record<string, any>) => {
          checkouts.push(args);
          return { url: "https://checkout.stripe.com/c/pay/cs_test_1" };
        }),
      },
    },
    billingPortal: {
      sessions: {
        create: jest.fn(async (args: Record<string, any>) => {
          portals.push(args);
          return { url: "https://billing.stripe.com/p/session/test_1" };
        }),
      },
    },
    customers: {
      retrieve: jest.fn(async () => ({ id: "cus_1", currency: "usd" })),
    },
    prices: {
      retrieve: jest.fn(async () => ({
        id: "price_credits",
        currency: "usd",
        unit_amount: 107,
        currency_options: { usd: { unit_amount: 107 } },
      })),
    },
  })),
);
jest.mock("../repositories/OrganizationLicenseRepository", () => ({
  OrganizationLicenseRepository: {
    findOne: jest.fn(async () => ({
      id: "lic-1",
      organizationId: "org-1",
      teamId: "team-1",
      stripeCustomerId: "cus_1",
    })),
    save: jest.fn(),
  },
}));
jest.mock("../config/utils/cache", () => ({ clearCacheByPrefix: jest.fn() }));
const notifyPaymentFailed = jest.fn(async (_payload: any) => {});
const notifyTrialExpiring = jest.fn(async (_payload: any) => {});
jest.mock("./KodusNotificationClient", () => ({
  KodusNotificationClient: {
    notifyPaymentFailed: (p: any) => notifyPaymentFailed(p),
    notifyTrialExpiring: (p: any) => notifyTrialExpiring(p),
  },
}));
const cronJobs: Record<string, () => Promise<void>> = {};
jest.mock("node-cron", () => ({
  schedule: (expression: string, job: () => Promise<void>) => {
    cronJobs[expression] = job;
  },
}));
jest.mock("./OrganizationLicenseService", () => ({
  OrganizationLicenseService: {
    findTrialsExpiringInWindow: jest.fn(async (days: number) =>
      days === 7
        ? [{ organizationId: "org-1", teamId: "team-1", trialEnd: new Date() }]
        : [],
    ),
  },
}));
jest.mock("./ConnectionLicenseService", () => ({
  ConnectionLicenseService: {
    resolve: jest.fn(async () => ({
      workspace: {
        id: "lic-1",
        organizationId: "org-1",
        teamId: "team-1",
        stripeCustomerId: "cus_1",
      },
    })),
  },
}));
jest.mock("../config/planPricing", () => ({
  getPriceIdForPlan: () => "price_plan",
  getPlanTypeByPriceId: jest.fn(),
}));
jest.mock("./CreditService", () => ({ CreditService: {} }));
jest.mock("./AutoTopUpService", () => ({ AutoTopUpService: {} }));
jest.mock("./PortalConfigurationService", () => ({
  PortalConfigurationService: { resolve: jest.fn(async () => undefined) },
}));

describe.each([
  "https://app.kodus.io",
  "https://app.kodus.io/",
  "https://app.kodus.io/setup",
  "https://app.kodus.io/setup/",
])("web links with FRONTEND_URL=%s", (frontendUrl) => {
  let StripeService: typeof import("./StripeService").StripeService;

  beforeAll(async () => {
    await import("../cron");
    process.env.STRIPE_SECRET_KEY = "sk_test_x";
    process.env.STRIPE_CREDITS_PRICE_ID = "price_credits";
    ({ StripeService } = await import("./StripeService"));
  });

  beforeEach(() => {
    process.env.FRONTEND_URL = frontendUrl;
    checkouts.length = 0;
    portals.length = 0;
  });

  it("returns a plan checkout to /setup/subscription/success or /settings/subscription", async () => {
    await StripeService.createCheckoutSession("org-1", 2, "team-1");

    expect(checkouts[0].success_url).toBe(
      "https://app.kodus.io/setup/subscription/success?session_id={CHECKOUT_SESSION_ID}",
    );
    expect(checkouts[0].cancel_url).toBe(
      "https://app.kodus.io/settings/subscription",
    );
  });

  it("links the payment-failed notice to /settings/subscription", async () => {
    await StripeService.handleWebhookEvent({
      type: "invoice.payment_failed",
      data: { object: { subscription: "sub_1" } },
    } as any);

    expect(notifyPaymentFailed.mock.calls[0][0].updatePaymentUrl).toBe(
      "https://app.kodus.io/settings/subscription",
    );
  });

  it("links the trial-expiring notice to /settings/subscription", async () => {
    await cronJobs["0 12 * * *"]();

    expect(notifyTrialExpiring.mock.calls[0][0].upgradeUrl).toBe(
      "https://app.kodus.io/settings/subscription",
    );
  });

  it("returns a credit purchase to /byok", async () => {
    await StripeService.createCreditCheckoutSession("org-1", "team-1", 20);
    await StripeService.createCreditSetupSession("org-1", "team-1");

    expect(checkouts.map((c) => c.success_url)).toEqual([
      "https://app.kodus.io/byok?credits=success&session_id={CHECKOUT_SESSION_ID}#kodus",
      "https://app.kodus.io/byok?credits=card_saved#kodus",
    ]);
    expect(checkouts.map((c) => c.cancel_url)).toEqual([
      "https://app.kodus.io/byok?credits=cancel#kodus",
      "https://app.kodus.io/byok?credits=cancel#kodus",
    ]);
  });

  it("returns the Customer Portal to /settings/subscription", async () => {
    await StripeService.createCustomerPortalSession("org-1", "team-1");

    expect(portals[0].return_url).toBe(
      "https://app.kodus.io/settings/subscription",
    );
  });
});
