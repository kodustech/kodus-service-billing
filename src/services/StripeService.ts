import Stripe from "stripe";
import "dotenv/config";
import { OrganizationLicenseRepository } from "../repositories/OrganizationLicenseRepository";
import { SubscriptionStatus, PlanType } from "../entities/OrganizationLicense";
import { clearCacheByPrefix } from "../config/utils/cache";
import { getPlanTypeByPriceId, getPriceIdForPlan } from "../config/planPricing";
import { KodusNotificationClient } from "./KodusNotificationClient";
import { CreditService } from "./CreditService";
import { AutoTopUpService } from "./AutoTopUpService";
import {
  chargeForCredit,
  CREDITS_MARKUP_PCT,
  getCreditsPriceId,
} from "../config/creditPricing";
import { OrganizationLicense } from "../entities/OrganizationLicense";
import { ConnectionLicense } from "../entities/ConnectionLicense";
import { ConnectionLicenseRepository } from "../repositories/ConnectionLicenseRepository";
import { ConnectionLicenseService } from "./ConnectionLicenseService";

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY || "");

/** A subscription's licence: the workspace row or a connection's own. */
type SubscriptionOwner =
  | { kind: "workspace"; license: OrganizationLicense }
  | { kind: "connection"; license: ConnectionLicense };

const clearLicenseCaches = () => {
  clearCacheByPrefix("org-license");
  clearCacheByPrefix("user-license");
  clearCacheByPrefix("users-license");
};

/** The credit Price is re-read at most this often (it changes rarely). */
export const CREDITS_PRICE_CACHE_TTL_MS = 10 * 60 * 1000;

/** Raised instead of charging when the credit Price has no option in the
 *  customer's currency: charging another currency is never the fallback. */
export class CreditCurrencyNotSupportedError extends Error {
  readonly code = "CREDIT_CURRENCY_NOT_SUPPORTED";
  /** The message reaches the customer (the 409 body); the Price id is for
   *  the log only. */
  constructor(
    readonly currency: string,
    readonly priceId: string,
  ) {
    super(
      `Credits can't be charged in ${currency.toUpperCase()} yet. Contact ` +
        `support to buy credits.`,
    );
    this.name = "CreditCurrencyNotSupportedError";
  }
}

/** A primary bind dropped the connection's licence while its checkout was
 *  opening. Nothing was charged; asking again bills the workspace. */
export class CheckoutRetryError extends Error {
  readonly code = "CHECKOUT_RETRY";
  constructor() {
    super("The connection's billing changed while checkout was opening. Try again.");
    this.name = "CheckoutRetryError";
  }
}

/**
 * Minor-unit price of ONE credit unit (US$1 of credit, markup included) in
 * `currency`: the Price's own `unit_amount` for its default currency, the
 * matching `currency_options` entry otherwise. Null when the Price is not
 * sold in that currency.
 */
export function creditUnitAmount(
  price: Pick<
    Stripe.Price,
    "currency" | "unit_amount" | "unit_amount_decimal" | "currency_options"
  >,
  currency: string,
): number | null {
  const c = currency.toLowerCase();
  const option =
    c === price.currency.toLowerCase()
      ? price
      : (price.currency_options?.[c] ?? null);
  if (!option) return null;
  if (typeof option.unit_amount === "number" && option.unit_amount > 0) {
    return option.unit_amount;
  }
  const decimal = Number(option.unit_amount_decimal);
  return Number.isFinite(decimal) && decimal > 0 ? decimal : null;
}

let creditsPriceCache: {
  id: string;
  price: Stripe.Price;
  expiresAt: number;
} | null = null;

export class StripeService {
  // Criar sessão de checkout para assinatura
  static async createCheckoutSession(
    organizationId: string,
    quantity: number,
    teamId: string,
    planType: PlanType = PlanType.TEAMS_MANAGED_LEGACY,
    connectionId?: string
  ): Promise<string | null> {
    const pool = await ConnectionLicenseService.resolve(
      organizationId,
      teamId,
      connectionId,
      { create: true }
    );

    if (!pool) return null;

    // A primary bind leaves this licence alone while the checkout can still
    // complete (ConnectionLicenseService.checkoutPending). Only the start is
    // written: the row may have changed since it was read.
    if (pool.connection) {
      const held = await ConnectionLicenseRepository.update(
        { id: pool.connection.id },
        { checkoutStartedAt: new Date() }
      );
      if ((held.affected ?? 0) === 0) {
        // A bind dropped the licence first. Its seats are now the
        // workspace's, which may already be subscribed: no checkout here.
        console.log(
          JSON.stringify({
            message: "checkout_connection_licence_gone",
            organizationId,
            teamId,
            connectionId,
            connectionLicenseId: pool.connection.id,
          })
        );
        throw new CheckoutRetryError();
      }
    }
    const license = pool.workspace;

    const session = await stripe.checkout.sessions.create({
      payment_method_types: ["card"],
      line_items: [
        {
          price: getPriceIdForPlan(planType),
          quantity: quantity,
          adjustable_quantity: {
            enabled: true,
            minimum: 1,
          },
        },
      ],
      mode: "subscription",
      allow_promotion_codes: true,
      // One customer per workspace: the wallet's card and every connection's
      // subscription land on the same invoices and portal.
      ...(license.stripeCustomerId ? { customer: license.stripeCustomerId } : {}),
      success_url: `${process.env.FRONTEND_URL}/subscription/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${process.env.FRONTEND_URL}/subscription/cancel`,
      client_reference_id: organizationId,
      metadata: {
        organizationId: organizationId,
        teamId: teamId,
        licenseId: license.id,
        planType: planType,
        ...(pool.connection
          ? {
              connectionLicenseId: pool.connection.id,
              connectionId: pool.connection.connectionId,
            }
          : {}),
      },
    });

    console.log(
      JSON.stringify({
        message: "subscription_checkout_created",
        organizationId,
        teamId,
        licenseId: license.id,
        connectionLicenseId: pool.connection?.id ?? null,
        planType,
        quantity,
      })
    );

    if (!session.url) {
      throw new Error("Stripe created a checkout session without a checkout URL");
    }
    return session.url;
  }

  /** The licence a subscription is billed on. */
  private static async findSubscriptionOwner(
    subscriptionId: string
  ): Promise<SubscriptionOwner | null> {
    const workspace = await OrganizationLicenseRepository.findOne({
      where: { stripeSubscriptionId: subscriptionId },
    });
    if (workspace) return { kind: "workspace", license: workspace };

    const connection = await ConnectionLicenseRepository.findOne({
      where: { stripeSubscriptionId: subscriptionId },
    });
    return connection ? { kind: "connection", license: connection } : null;
  }

  private static async saveOwner(owner: SubscriptionOwner): Promise<void> {
    if (owner.kind === "workspace") {
      await OrganizationLicenseRepository.save(owner.license);
    } else {
      await ConnectionLicenseRepository.save(owner.license);
    }
    clearLicenseCaches();
  }

  private static notifyOwnerPlan(owner: SubscriptionOwner): void {
    KodusNotificationClient.notifyPlanChanged({
      organizationId: owner.license.organizationId,
      teamId: owner.license.teamId,
      ...(owner.kind === "connection"
        ? { connectionId: owner.license.connectionId }
        : {}),
      planType: owner.license.planType,
      subscriptionStatus: owner.license.subscriptionStatus,
    }).catch(() => {
      /* defense-in-depth — client swallows internally */
    });
  }

  /**
   * The multi-currency credit Price, with every `currency_options` entry.
   * Cached in memory for `CREDITS_PRICE_CACHE_TTL_MS`: auto top-ups read it
   * on every charge and the Price changes only when someone edits it.
   */
  static async getCreditsPrice(): Promise<Stripe.Price> {
    const id = getCreditsPriceId();
    const now = Date.now();
    if (
      creditsPriceCache &&
      creditsPriceCache.id === id &&
      creditsPriceCache.expiresAt > now
    ) {
      return creditsPriceCache.price;
    }
    const price = await stripe.prices.retrieve(id, {
      expand: ["currency_options"],
    });
    creditsPriceCache = {
      id,
      price,
      expiresAt: now + CREDITS_PRICE_CACHE_TTL_MS,
    };
    return price;
  }

  /** Drop the cached credit Price (tests, or after editing the Price). */
  static resetCreditsPriceCache(): void {
    creditsPriceCache = null;
  }

  /**
   * The currency an org's credits are charged in: Stripe's own
   * `customer.currency` (set once they have recurring billing, and locked),
   * else the currency of their last paid credit purchase (`creditCurrency`,
   * recorded by the webhook), else null.
   */
  static async creditCurrencyOf(
    license: Pick<OrganizationLicense, "stripeCustomerId" | "creditCurrency">,
  ): Promise<string | null> {
    let currency: string | null = null;
    if (license.stripeCustomerId) {
      const retrieved = await stripe.customers.retrieve(
        license.stripeCustomerId,
      );
      if (!retrieved.deleted) {
        currency = (retrieved as Stripe.Customer).currency ?? null;
      }
    }
    currency = currency || license.creditCurrency || null;
    return currency ? currency.toLowerCase() : null;
  }

  /**
   * One-time Checkout for a prepaid credit pack ("Kodus as the provider").
   * Sold as `creditUsd` units of the multi-currency credit Price (one unit =
   * US$1 of credit, markup included), so a BRL customer pays the Price's BRL
   * option and a USD customer the default. The ledger is credited with
   * `creditUsd` (list-price USD) when `checkout.session.completed` arrives,
   * whatever currency was presented; the metadata `kind` is what the shared
   * webhook handler branches on.
   */
  static async createCreditCheckoutSession(
    organizationId: string,
    teamId: string,
    creditUsd: number
  ): Promise<string> {
    const priceId = getCreditsPriceId();

    const license = await OrganizationLicenseRepository.findOne({
      where: { organizationId, teamId },
    });

    if (!license) {
      throw new Error("Organização não encontrada");
    }

    const chargeUsd = chargeForCredit(creditUsd);

    // Stripe locks a customer to the currency they already pay in, so pin the
    // session to it and Stripe picks the matching currency option. A new
    // customer (or one with no currency yet) gets no `currency`: Checkout
    // then localizes from the buyer's location.
    const currency = await this.creditCurrencyOf(license);
    if (currency) {
      const price = await this.getCreditsPrice();
      if (creditUnitAmount(price, currency) === null) {
        throw new CreditCurrencyNotSupportedError(currency, priceId);
      }
    }

    const session = await stripe.checkout.sessions.create({
      payment_method_types: ["card"],
      mode: "payment",
      line_items: [{ price: priceId, quantity: creditUsd }],
      ...(currency ? { currency } : {}),
      // Attach to the existing customer so the receipt and the portal line
      // up with the subscription; otherwise let Checkout create one and the
      // webhook stores it.
      ...(license.stripeCustomerId
        ? { customer: license.stripeCustomerId }
        : { customer_creation: "always" as const }),
      success_url: `${process.env.FRONTEND_URL}/byok?credits=success&session_id={CHECKOUT_SESSION_ID}#kodus`,
      cancel_url: `${process.env.FRONTEND_URL}/byok?credits=cancel#kodus`,
      client_reference_id: organizationId,
      metadata: {
        kind: "credit_pack",
        organizationId,
        teamId,
        licenseId: license.id,
        creditUsd: String(creditUsd),
        // USD-equivalent of the charge. The amount actually paid, and its
        // currency, are the session's `amount_total` / `currency`, recorded on
        // the ledger entry by the webhook.
        chargeUsd: String(chargeUsd),
        markupPct: String(CREDITS_MARKUP_PCT),
        priceId,
        requestedCurrency: currency ?? "auto",
      },
      // Stripe does NOT copy session metadata onto the PaymentIntent.
      payment_intent_data: {
        // Keep the card so auto top-up can charge it later without the
        // customer in the loop; the webhook records the payment method.
        setup_future_usage: "off_session",
        metadata: {
          kind: "credit_pack",
          organizationId,
          teamId,
          creditUsd: String(creditUsd),
        },
      },
    });

    return session.url || "";
  }

  /**
   * Checkout in `setup` mode: saves a card for auto top-up without charging
   * it. Used when the org wants auto top-up before (or without) a first
   * pack purchase, or to replace the card on file.
   */
  static async createCreditSetupSession(
    organizationId: string,
    teamId: string
  ): Promise<string> {
    const license = await OrganizationLicenseRepository.findOne({
      where: { organizationId, teamId },
    });
    if (!license) {
      throw new Error("Organização não encontrada");
    }
    const customer = await this.ensureCustomer(license);
    const session = await stripe.checkout.sessions.create({
      mode: "setup",
      payment_method_types: ["card"],
      customer,
      success_url: `${process.env.FRONTEND_URL}/byok?credits=card_saved#kodus`,
      cancel_url: `${process.env.FRONTEND_URL}/byok?credits=cancel#kodus`,
      client_reference_id: organizationId,
      metadata: {
        kind: "credit_payment_method",
        organizationId,
        teamId,
        licenseId: license.id,
      },
    });
    return session.url || "";
  }

  /** The org's Stripe customer, created on demand for credit-only orgs. */
  private static async ensureCustomer(
    license: OrganizationLicense
  ): Promise<string> {
    if (license.stripeCustomerId) return license.stripeCustomerId;
    const customer = await stripe.customers.create({
      metadata: {
        organizationId: license.organizationId,
        teamId: license.teamId,
      },
    });
    license.stripeCustomerId = customer.id;
    await OrganizationLicenseRepository.save(license);
    clearCacheByPrefix("org-license");
    return customer.id;
  }

  /** "Visa •••• 4242" for the UI; null when Stripe has no card details. */
  static async describePaymentMethod(
    paymentMethodId: string
  ): Promise<string | null> {
    const pm = await stripe.paymentMethods.retrieve(paymentMethodId);
    if (pm.card) {
      const brand =
        pm.card.brand.charAt(0).toUpperCase() + pm.card.brand.slice(1);
      return `${brand} •••• ${pm.card.last4}`;
    }
    return pm.type ?? null;
  }

  static async detachPaymentMethod(paymentMethodId: string): Promise<void> {
    await stripe.paymentMethods.detach(paymentMethodId);
  }

  /**
   * The off-session PaymentIntent request for a NEW auto top-up attempt.
   * Built once per attempt: the caller stores it under the attempt's
   * idempotency key before sending, and a retry replays it as stored.
   *
   * Charged in the customer's currency at the credit Price's rate for it
   * (`creditUsd` × that currency's unit amount), so an auto top-up costs the
   * same as buying the same credit through Checkout. A customer with no
   * known currency is charged in the Price's default currency (USD). A
   * currency the Price is not sold in throws `CreditCurrencyNotSupportedError`
   * before anything reaches Stripe.
   */
  static async autoTopUpRequest(input: {
    license: OrganizationLicense;
    paymentMethodId: string;
    /** USD-equivalent of the charge, for the metadata only. */
    chargeUsd: number;
    /** Whole dollars of credit: the quantity of the credit Price. */
    creditUsd: number;
  }): Promise<Stripe.PaymentIntentCreateParams> {
    const priceId = getCreditsPriceId();
    const customer = await this.ensureCustomer(input.license);
    const price = await this.getCreditsPrice();
    const currency =
      (await this.creditCurrencyOf(input.license)) ??
      price.currency.toLowerCase();
    const unitAmount = creditUnitAmount(price, currency);
    if (unitAmount === null) {
      throw new CreditCurrencyNotSupportedError(currency, priceId);
    }
    return {
      amount: Math.round(input.creditUsd * unitAmount),
      currency,
      customer,
      payment_method: input.paymentMethodId,
      off_session: true,
      confirm: true,
      description: `Kodus credits auto top-up — $${input.creditUsd.toFixed(2)} (includes ${CREDITS_MARKUP_PCT}% platform fee)`,
      metadata: {
        kind: "credit_auto_topup",
        organizationId: input.license.organizationId,
        teamId: input.license.teamId,
        creditUsd: String(input.creditUsd),
        chargeUsd: String(input.chargeUsd),
        markupPct: String(CREDITS_MARKUP_PCT),
        priceId,
      },
    };
  }

  /**
   * The request an attempt claimed BEFORE requests were stored sent: USD at
   * `chargeUsd`, no Price. Rebuilt byte for byte from that version so its
   * key replays it as Stripe already has it; any other parameters under that
   * key are refused, and the attempt would park without crediting a charge
   * that may have been captured.
   */
  static async legacyAutoTopUpRequest(input: {
    license: OrganizationLicense;
    paymentMethodId: string;
    chargeUsd: number;
    creditUsd: number;
  }): Promise<Stripe.PaymentIntentCreateParams> {
    const customer = await this.ensureCustomer(input.license);
    return {
      amount: Math.round(input.chargeUsd * 100),
      currency: "usd",
      customer,
      payment_method: input.paymentMethodId,
      off_session: true,
      confirm: true,
      description: `Kodus credits auto top-up — $${input.creditUsd.toFixed(2)} (includes ${CREDITS_MARKUP_PCT}% platform fee)`,
      metadata: {
        kind: "credit_auto_topup",
        organizationId: input.license.organizationId,
        teamId: input.license.teamId,
        creditUsd: String(input.creditUsd),
        chargeUsd: String(input.chargeUsd),
        markupPct: String(CREDITS_MARKUP_PCT),
      },
    };
  }

  /**
   * Off-session charge of the saved card. Confirmed in one call; a card that
   * needs authentication or declines throws, and the caller records the
   * error instead of retrying blindly. One key per claimed attempt: a retry
   * after a timeout returns the SAME PaymentIntent instead of charging the
   * card again.
   */
  static async createAutoTopUpIntent(
    params: Stripe.PaymentIntentCreateParams,
    idempotencyKey: string,
  ): Promise<Stripe.PaymentIntent> {
    return stripe.paymentIntents.create(params, { idempotencyKey });
  }

  static async handleWebhookEvent(event: Stripe.Event): Promise<void> {
    switch (event.type) {
      case "checkout.session.completed":
        await this.handleCheckoutSessionCompleted(
          event.data.object as Stripe.Checkout.Session
        );
        break;

      case "invoice.payment_failed":
        await this.handlePaymentFailed(event.data.object as Stripe.Invoice);
        break;

      case "customer.subscription.updated":
        await this.handleSubscriptionUpdated(
          event.data.object as Stripe.Subscription
        );
        break;

      case "customer.subscription.deleted":
        await this.handleSubscriptionCanceled(
          event.data.object as Stripe.Subscription
        );
        break;

      default:
        console.log(`Evento não manipulado: ${event.type}`);
    }
  }

  private static async handleCheckoutSessionCompleted(
    session: Stripe.Checkout.Session
  ): Promise<void> {
    if (!session.metadata?.organizationId) return;

    const organizationId = session.metadata.organizationId;

    // A credit-pack purchase is NOT a subscription: it must never touch
    // planType / totalLicenses / stripeSubscriptionId. Branch before any of
    // that. Idempotent on the session id — Stripe redelivers.
    if (session.metadata.kind === "credit_pack") {
      await this.handleCreditPackPaid(session, organizationId);
      return;
    }
    if (session.metadata.kind === "credit_payment_method") {
      await this.handleCreditCardSaved(session, organizationId);
      return;
    }

    // The session's own licence id names the workspace: an organization
    // can hold several, and the first one found by organization used to
    // take another workspace's subscription.
    const licenseId = session.metadata.licenseId;
    const workspace = licenseId
      ? await OrganizationLicenseRepository.findOne({ where: { id: licenseId } })
      : await OrganizationLicenseRepository.findOne({
          where: session.metadata.teamId
            ? { organizationId, teamId: session.metadata.teamId }
            : { organizationId },
        });

    if (!workspace) return;

    let owner: SubscriptionOwner = { kind: "workspace", license: workspace };
    const connectionLicenseId = session.metadata.connectionLicenseId;
    if (connectionLicenseId) {
      const connection = await ConnectionLicenseRepository.findOne({
        where: { id: connectionLicenseId, organizationLicenseId: workspace.id },
      });
      if (!connection) {
        console.error(
          JSON.stringify({
            message: "subscription_checkout_connection_missing",
            sessionId: session.id,
            licenseId: workspace.id,
            connectionLicenseId,
          })
        );
        return;
      }
      owner = { kind: "connection", license: connection };
      if (!workspace.stripeCustomerId && session.customer) {
        workspace.stripeCustomerId = session.customer as string;
        await OrganizationLicenseRepository.save(workspace);
      }
    } else {
      workspace.stripeCustomerId = session.customer as string;
    }

    owner.license.subscriptionStatus = SubscriptionStatus.ACTIVE;
    owner.license.stripeSubscriptionId = session.subscription as string;

    // Se houver quantity nos line_items
    const lineItems = await stripe.checkout.sessions.listLineItems(session.id);
    if (lineItems.data.length > 0) {
      owner.license.totalLicenses = lineItems.data[0].quantity || 0;

      // Identificar plano pelo Price ID
      const priceId = lineItems.data[0]?.price?.id;
      owner.license.planType = getPlanTypeByPriceId(priceId);
    }

    await this.saveOwner(owner);

    console.log(
      JSON.stringify({
        message: "subscription_activated",
        sessionId: session.id,
        organizationId,
        licenseId: workspace.id,
        connectionLicenseId:
          owner.kind === "connection" ? owner.license.id : null,
        planType: owner.license.planType,
        totalLicenses: owner.license.totalLicenses,
      })
    );

    this.notifyOwnerPlan(owner);
  }

  private static async handleCreditPackPaid(
    session: Stripe.Checkout.Session,
    organizationId: string
  ): Promise<void> {
    if (session.payment_status !== "paid") {
      console.log(
        `Credit pack session ${session.id} not paid yet (${session.payment_status}); skipping`
      );
      return;
    }

    const creditUsd = Number(session.metadata?.creditUsd);
    if (!Number.isFinite(creditUsd) || creditUsd <= 0) {
      console.error(
        `Credit pack session ${session.id} carries no valid creditUsd metadata`
      );
      return;
    }

    const teamId = session.metadata?.teamId || undefined;

    // Capture the customer for orgs that never had a subscription, so the
    // portal/receipts work for credit-only customers too.
    const license = await OrganizationLicenseRepository.findOne({
      where: teamId ? { organizationId, teamId } : { organizationId },
    });
    if (license && !license.stripeCustomerId && session.customer) {
      license.stripeCustomerId = session.customer as string;
      await OrganizationLicenseRepository.save(license);
    }

    // The pack's card was saved off-session (setup_future_usage): keep it as
    // the auto top-up card so "turn on auto top-up" needs no second form.
    const paymentIntentId =
      typeof session.payment_intent === "string"
        ? session.payment_intent
        : session.payment_intent?.id;
    if (license && paymentIntentId) {
      await this.rememberCardFromPaymentIntent(license, paymentIntentId).catch(
        (err) => console.error("Could not record the credit-pack card", err)
      );
    }

    await CreditService.applyPurchase({
      organizationId,
      teamId,
      creditUsd,
      usageKey: `stripe:checkout:${session.id}`,
      metadata: {
        stripeSessionId: session.id,
        stripePaymentIntentId:
          typeof session.payment_intent === "string"
            ? session.payment_intent
            : session.payment_intent?.id,
        chargeUsd: Number(session.metadata?.chargeUsd),
        markupPct: Number(session.metadata?.markupPct),
        priceId: session.metadata?.priceId,
        // What was actually paid: minor units of `currency` (BRL centavos
        // for a BRL buyer), not necessarily US cents.
        amountTotalCents: session.amount_total,
        currency: session.currency,
      },
    });

    // Remember the currency they paid in: for a customer Stripe has not
    // locked to a currency, it is the only record that their auto top-ups
    // must charge BRL rather than the Price's USD default. Written after the
    // credit so a failure never holds back a paid purchase, and NOT caught:
    // the webhook then fails, Stripe redelivers it, the credit is skipped as
    // already applied (same usageKey) and this write is retried.
    if (license && session.currency) {
      await OrganizationLicenseRepository.update(
        { id: license.id },
        { creditCurrency: session.currency.toLowerCase() },
      );
    }

    clearCacheByPrefix("org-license");
  }

  private static async rememberCardFromPaymentIntent(
    license: OrganizationLicense,
    paymentIntentId: string
  ): Promise<void> {
    const intent = await stripe.paymentIntents.retrieve(paymentIntentId);
    const pm =
      typeof intent.payment_method === "string"
        ? intent.payment_method
        : intent.payment_method?.id;
    if (!pm) return;
    const label = await this.describePaymentMethod(pm).catch(() => null);
    await AutoTopUpService.attachPaymentMethod(license, pm, label);
  }

  private static async handleCreditCardSaved(
    session: Stripe.Checkout.Session,
    organizationId: string
  ): Promise<void> {
    const teamId = session.metadata?.teamId || undefined;
    const license = await OrganizationLicenseRepository.findOne({
      where: teamId ? { organizationId, teamId } : { organizationId },
    });
    if (!license) return;
    if (!license.stripeCustomerId && session.customer) {
      license.stripeCustomerId = session.customer as string;
      await OrganizationLicenseRepository.save(license);
    }
    const setupIntentId =
      typeof session.setup_intent === "string"
        ? session.setup_intent
        : session.setup_intent?.id;
    if (!setupIntentId) return;
    const intent = await stripe.setupIntents.retrieve(setupIntentId);
    const pm =
      typeof intent.payment_method === "string"
        ? intent.payment_method
        : intent.payment_method?.id;
    if (!pm) return;
    const label = await this.describePaymentMethod(pm).catch(() => null);
    await AutoTopUpService.attachPaymentMethod(license, pm, label);
  }

  private static async handlePaymentFailed(
    invoice: Stripe.Invoice
  ): Promise<void> {
    if (!invoice.subscription) return;

    const owner = await this.findSubscriptionOwner(
      invoice.subscription as string
    );

    if (!owner) return;
    const license = owner.license;

    license.subscriptionStatus = SubscriptionStatus.PAYMENT_FAILED;
    await this.saveOwner(owner);

    // Fire-and-forget customer notification. The client never throws,
    // but the explicit catch is a second line of defense to guarantee
    // the rest of the Stripe webhook handler proceeds untouched.
    KodusNotificationClient.notifyPaymentFailed({
      organizationId: license.organizationId,
      teamId: license.teamId,
      amount: invoice.amount_due ?? 0,
      currency: invoice.currency ?? "",
      failureReason:
        (invoice.last_finalization_error as { message?: string } | undefined)
          ?.message ?? "Payment failed",
      nextRetryAt: invoice.next_payment_attempt
        ? new Date(invoice.next_payment_attempt * 1000).toISOString()
        : undefined,
      updatePaymentUrl: process.env.FRONTEND_URL
        ? `${process.env.FRONTEND_URL}/settings/subscription`
        : undefined,
    }).catch(() => {
      /* unreachable — client swallows internally; defense-in-depth only */
    });
  }

  private static async handleSubscriptionUpdated(
    subscription: Stripe.Subscription
  ): Promise<void> {
    const owner = await this.findSubscriptionOwner(subscription.id);

    if (!owner) return;
    const license = owner.license;

    // Atualizar o status da assinatura
    if (subscription.status === "active") {
      license.subscriptionStatus = SubscriptionStatus.ACTIVE;
    } else if (
      subscription.status === "past_due" ||
      subscription.status === "unpaid"
    ) {
      license.subscriptionStatus = SubscriptionStatus.PAYMENT_FAILED;
    } else if (subscription.status === "canceled") {
      license.subscriptionStatus = SubscriptionStatus.CANCELED;
    }

    // Atualizar o número total de licenças se houver mudança
    const lineItems = await stripe.subscriptionItems.list({
      subscription: subscription.id,
    });

    if (lineItems.data.length > 0) {
      license.totalLicenses = lineItems.data[0].quantity || 0;
    }

    await this.saveOwner(owner);
    this.notifyOwnerPlan(owner);
  }

  private static async handleSubscriptionCanceled(
    subscription: Stripe.Subscription
  ): Promise<void> {
    const owner = await this.findSubscriptionOwner(subscription.id);

    if (!owner) return;

    owner.license.subscriptionStatus = SubscriptionStatus.CANCELED;
    await this.saveOwner(owner);
    this.notifyOwnerPlan(owner);

    // TODO: Expirar licenças de usuários
  }

  static async createCustomerPortalSession(
    organizationId: string,
    teamId: string
  ): Promise<string> {
    // Buscar a licença da organização
    const license = await OrganizationLicenseRepository.findOne({
      where: { organizationId, teamId },
    });

    if (!license || !license.stripeCustomerId) {
      throw new Error("Organização não encontrada ou sem assinatura ativa");
    }

    const configuration = await this.resolvePortalConfiguration(
      license.stripeCustomerId,
      license.stripeSubscriptionId
    );

    const session = await stripe.billingPortal.sessions.create({
      customer: license.stripeCustomerId,
      return_url: `${process.env.FRONTEND_URL}/subscription`,
      ...(configuration ? { configuration } : {}),
    });

    return session.url;
  }

  /** Price id -> portal configuration id, resolved once per process. */
  private static portalConfigByPrice = new Map<string, Promise<string>>();

  /** Test hook: forget every resolved portal configuration. */
  static resetPortalConfigurationCache(): void {
    this.portalConfigByPrice.clear();
  }

  /**
   * The portal configuration that lets this customer change the quantity of
   * their own plan. A configuration may list only one price per product and
   * interval, and every plan is a price of the same product, so each price
   * gets its own configuration, tagged with `PORTAL_CONFIG_PRICE_METADATA`.
   * Undefined (the account default) whenever anything is missing or fails:
   * the customer always reaches the portal.
   */
  static async resolvePortalConfiguration(
    customerId: string,
    subscriptionId?: string | null
  ): Promise<string | undefined> {
    try {
      const price = await this.findPortalPrice(customerId, subscriptionId);
      if (!price) return undefined;

      let pending = this.portalConfigByPrice.get(price.id);
      if (!pending) {
        pending = this.findOrCreatePortalConfiguration(price);
        this.portalConfigByPrice.set(price.id, pending);
        // A failure is not cached: the next session tries again.
        pending.catch(() => this.portalConfigByPrice.delete(price.id));
      }
      return await pending;
    } catch (err) {
      console.error(
        "Could not resolve a portal configuration; using the default",
        err
      );
      return undefined;
    }
  }

  /** The price of the customer's live subscription, if it can be listed in a
   *  portal configuration (an active, non-inline price). */
  private static async findPortalPrice(
    customerId: string,
    subscriptionId?: string | null
  ): Promise<Stripe.Price | undefined> {
    let subscription: Stripe.Subscription | undefined;

    if (subscriptionId) {
      const own = await stripe.subscriptions.retrieve(subscriptionId);
      if (
        PORTAL_SUBSCRIPTION_STATUSES.includes(own.status) &&
        stripeId(own.customer) === customerId
      ) {
        subscription = own;
      }
    }

    if (!subscription) {
      const { data } = await stripe.subscriptions.list({
        customer: customerId,
        status: "all",
        limit: 20,
      });
      subscription = data.find((s) =>
        PORTAL_SUBSCRIPTION_STATUSES.includes(s.status)
      );
    }

    // Inline (price_data) and archived prices are inactive, and Stripe
    // refuses them in a configuration: those customers get the default.
    const price = subscription?.items.data[0]?.price;
    return price?.active ? price : undefined;
  }

  private static async findOrCreatePortalConfiguration(
    price: Stripe.Price
  ): Promise<string> {
    for await (const config of stripe.billingPortal.configurations.list({
      active: true,
      limit: 100,
    })) {
      if (config.metadata?.[PORTAL_CONFIG_PRICE_METADATA] === price.id) {
        return config.id;
      }
    }

    const defaults = await this.defaultPortalConfiguration();
    const product = stripeId(price.product);

    const created = await stripe.billingPortal.configurations.create({
      business_profile: compact({
        headline: defaults?.business_profile.headline,
        privacy_policy_url: defaults?.business_profile.privacy_policy_url,
        terms_of_service_url: defaults?.business_profile.terms_of_service_url,
      }),
      ...(defaults?.default_return_url
        ? { default_return_url: defaults.default_return_url }
        : {}),
      features: {
        customer_update: defaults
          ? {
              enabled: defaults.features.customer_update.enabled,
              allowed_updates: defaults.features.customer_update.allowed_updates,
            }
          : {
              enabled: true,
              allowed_updates: ["name", "email", "address", "phone"],
            },
        invoice_history: {
          enabled: defaults?.features.invoice_history.enabled ?? true,
        },
        payment_method_update: {
          enabled: defaults?.features.payment_method_update.enabled ?? true,
        },
        subscription_cancel: defaults
          ? {
              enabled: defaults.features.subscription_cancel.enabled,
              mode: defaults.features.subscription_cancel.mode,
              proration_behavior:
                defaults.features.subscription_cancel.proration_behavior,
              cancellation_reason: {
                enabled:
                  defaults.features.subscription_cancel.cancellation_reason
                    .enabled,
                options:
                  defaults.features.subscription_cancel.cancellation_reason
                    .options,
              },
            }
          : { enabled: true, mode: "at_period_end", proration_behavior: "none" },
        subscription_update: {
          enabled: true,
          default_allowed_updates: ["quantity"],
          proration_behavior: "always_invoice",
          products: [
            {
              product,
              prices: [price.id],
              adjustable_quantity: { enabled: true, minimum: 1 },
            } as Stripe.BillingPortal.ConfigurationCreateParams.Features.SubscriptionUpdate.Product,
          ],
        },
      },
      metadata: { [PORTAL_CONFIG_PRICE_METADATA]: price.id },
    });

    return created.id;
  }

  /** The account's default configuration, whose other features each
   *  per-price configuration copies. Undefined if it cannot be read. */
  private static async defaultPortalConfiguration(): Promise<
    Stripe.BillingPortal.Configuration | undefined
  > {
    try {
      const { data } = await stripe.billingPortal.configurations.list({
        is_default: true,
        limit: 1,
      });
      return data[0];
    } catch (err) {
      console.error("Could not read the default portal configuration", err);
      return undefined;
    }
  }
}

/** Metadata key that tags a portal configuration with the price it serves. */
export const PORTAL_CONFIG_PRICE_METADATA = "kodus_price_id";

const PORTAL_SUBSCRIPTION_STATUSES: Stripe.Subscription.Status[] = [
  "active",
  "trialing",
  "past_due",
];

const stripeId = (value: string | { id: string }): string =>
  typeof value === "string" ? value : value.id;

/** Drops null/undefined fields (Stripe rejects explicit nulls on create). */
const compact = <T extends Record<string, unknown>>(obj: T) =>
  Object.fromEntries(
    Object.entries(obj).filter(([, v]) => v !== null && v !== undefined)
  ) as { [K in keyof T]?: NonNullable<T[K]> };
