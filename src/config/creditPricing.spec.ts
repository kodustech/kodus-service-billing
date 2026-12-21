import { PlanType, SubscriptionStatus } from "../entities/OrganizationLicense";
import {
  chargeForCredit,
  creditPriceIdFor,
  CreditsPriceNotConfiguredError,
  isCreditSubscriber,
  markupPctOfPrice,
} from "./creditPricing";

/**
 * Subscribers (ACTIVE paid plan) buy credits through their own Price; every
 * other org through the standard one. The fee is read from the Price that
 * will be charged, so the quote cannot disagree with the charge.
 */
describe("credit Price per org", () => {
  const env = { ...process.env };
  beforeEach(() => {
    process.env.STRIPE_CREDITS_PRICE_ID = "price_standard";
    process.env.STRIPE_CREDITS_SUBSCRIBER_PRICE_ID = "price_subscriber";
  });
  afterAll(() => {
    process.env = env;
  });

  it.each([
    PlanType.TEAMS_BYOK,
    PlanType.TEAMS_MANAGED_ANNUAL,
    PlanType.ENTERPRISE_MANAGED,
  ])("gives an active %s subscriber the subscriber Price", (planType) => {
    const license = { subscriptionStatus: SubscriptionStatus.ACTIVE, planType };
    expect(isCreditSubscriber(license)).toBe(true);
    expect(creditPriceIdFor(license)).toBe("price_subscriber");
  });

  it("does not count the free plan, which is ACTIVE too", () => {
    const free = {
      subscriptionStatus: SubscriptionStatus.ACTIVE,
      planType: PlanType.FREE_BYOK,
    };
    expect(isCreditSubscriber(free)).toBe(false);
    expect(creditPriceIdFor(free)).toBe("price_standard");
  });

  it.each([
    SubscriptionStatus.TRIAL,
    SubscriptionStatus.PAYMENT_FAILED,
    SubscriptionStatus.CANCELED,
    SubscriptionStatus.EXPIRED,
    null,
    undefined,
  ])("gives %s the standard Price", (subscriptionStatus) => {
    const license = { subscriptionStatus, planType: PlanType.TEAMS_BYOK };
    expect(isCreditSubscriber(license)).toBe(false);
    expect(creditPriceIdFor(license)).toBe("price_standard");
  });

  it("gives subscribers the standard Price when the subscriber Price is not set", () => {
    delete process.env.STRIPE_CREDITS_SUBSCRIBER_PRICE_ID;
    expect(
      creditPriceIdFor({
        subscriptionStatus: SubscriptionStatus.ACTIVE,
        planType: PlanType.TEAMS_BYOK,
      }),
    ).toBe("price_standard");
  });

  it("refuses when the standard Price is needed and missing", () => {
    delete process.env.STRIPE_CREDITS_PRICE_ID;
    expect(() =>
      creditPriceIdFor({ subscriptionStatus: SubscriptionStatus.TRIAL }),
    ).toThrow(CreditsPriceNotConfiguredError);
  });
});

describe("markupPctOfPrice", () => {
  const price = (over: Record<string, unknown>) =>
    ({ id: "price_x", currency: "usd", ...over }) as never;

  it("reads the fee from the USD amount per US$1 of credit", () => {
    expect(markupPctOfPrice(price({ unit_amount: 110 }))).toBe(10);
    expect(markupPctOfPrice(price({ unit_amount: 107 }))).toBe(7);
    expect(markupPctOfPrice(price({ unit_amount: 100 }))).toBe(0);
  });

  it("reads a decimal-only amount", () => {
    expect(
      markupPctOfPrice(
        price({ unit_amount: null, unit_amount_decimal: "107.5" }),
      ),
    ).toBe(7.5);
  });

  it("reads the USD currency option when the default currency is not USD", () => {
    expect(
      markupPctOfPrice(
        price({
          currency: "brl",
          unit_amount: 598,
          currency_options: { usd: { unit_amount: 110 } },
        }),
      ),
    ).toBe(10);
  });

  it("refuses to guess when the Price has no USD amount", () => {
    expect(() =>
      markupPctOfPrice(price({ currency: "brl", unit_amount: 598 })),
    ).toThrow(/no USD amount/);
    expect(() => markupPctOfPrice(price({ unit_amount: 90 }))).toThrow();
  });
});

describe("chargeForCredit", () => {
  it("charges the credit plus the fee, to the cent", () => {
    expect(chargeForCredit(15, 10)).toBe(16.5);
    expect(chargeForCredit(15, 7)).toBe(16.05);
  });
});
