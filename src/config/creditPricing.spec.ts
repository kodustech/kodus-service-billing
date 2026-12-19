import { SubscriptionStatus } from "../entities/OrganizationLicense";
import {
  chargeForCredit,
  CREDITS_MARKUP_PCT,
  CREDITS_SUBSCRIBER_MARKUP_PCT,
  creditPricingFor,
  CreditsPriceNotConfiguredError,
  markupPctFor,
} from "./creditPricing";

/**
 * Two fees: 7% for subscribers (ACTIVE paid plan), 10% for everyone else.
 * Each fee has its own Stripe Price, and the quote must always be the fee of
 * the Price that will be charged.
 */
describe("credit pricing per org", () => {
  const env = { ...process.env };
  beforeEach(() => {
    process.env.STRIPE_CREDITS_PRICE_ID = "price_standard";
    process.env.STRIPE_CREDITS_SUBSCRIBER_PRICE_ID = "price_subscriber";
  });
  afterAll(() => {
    process.env = env;
  });

  it("defaults to 10% standard and 7% for subscribers", () => {
    expect(CREDITS_MARKUP_PCT).toBe(10);
    expect(CREDITS_SUBSCRIBER_MARKUP_PCT).toBe(7);
  });

  it("gives an active subscriber the subscriber Price at 7%", () => {
    const active = { subscriptionStatus: SubscriptionStatus.ACTIVE };
    expect(creditPricingFor(active)).toEqual({
      priceId: "price_subscriber",
      markupPct: 7,
    });
    expect(markupPctFor(active)).toBe(7);
  });

  it.each([
    SubscriptionStatus.TRIAL,
    SubscriptionStatus.PAYMENT_FAILED,
    SubscriptionStatus.CANCELED,
    SubscriptionStatus.EXPIRED,
    null,
    undefined,
  ])("charges %s the standard Price at 10%%", (subscriptionStatus) => {
    expect(creditPricingFor({ subscriptionStatus })).toEqual({
      priceId: "price_standard",
      markupPct: 10,
    });
    expect(markupPctFor({ subscriptionStatus })).toBe(10);
  });

  it("charges subscribers the standard Price and quotes its fee when the subscriber Price is not set", () => {
    delete process.env.STRIPE_CREDITS_SUBSCRIBER_PRICE_ID;
    const active = { subscriptionStatus: SubscriptionStatus.ACTIVE };
    expect(creditPricingFor(active)).toEqual({
      priceId: "price_standard",
      markupPct: 10,
    });
    expect(markupPctFor(active)).toBe(10);
  });

  it("refuses to price a non-subscriber when the standard Price is missing", () => {
    delete process.env.STRIPE_CREDITS_PRICE_ID;
    expect(() =>
      creditPricingFor({ subscriptionStatus: SubscriptionStatus.TRIAL }),
    ).toThrow(CreditsPriceNotConfiguredError);
  });

  it("charges the credit plus the given fee, to the cent", () => {
    expect(chargeForCredit(15, 10)).toBe(16.5);
    expect(chargeForCredit(15, 7)).toBe(16.05);
  });
});
