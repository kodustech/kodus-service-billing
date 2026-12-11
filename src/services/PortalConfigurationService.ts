import Stripe from "stripe";
import { createHash } from "crypto";
import catalog from "../data/planCatalog.json";
import { listPlanPriceEntries } from "../config/planPricing";

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY || "");

/** Metadata key that tags a portal configuration with the prices (and their
 *  seat minimums) it serves. Its value is `portalConfigurationKey()`. */
export const PORTAL_CONFIG_KEY_METADATA = "kodus_portal_key";
/** Readable list of the configuration's `price:minimum` pairs (informative). */
export const PORTAL_CONFIG_PRICES_METADATA = "kodus_portal_prices";

/** Stripe accepts at most this many products in `subscription_update`. */
export const PORTAL_MAX_PRODUCTS = 10;

const LIVE_STATUSES: Stripe.Subscription.Status[] = [
  "active",
  "trialing",
  "past_due",
];

type CatalogEntry = { id: string; aliases?: string[]; minimumSeats?: number };

/** One price the portal lets the customer change the quantity of. */
export type PortalPrice = {
  id: string;
  product: string;
  interval: string;
  minimum: number;
};

/** A resolved configuration, and the cache key to forget if it goes stale. */
export type PortalConfiguration = { id: string; key: string };

/**
 * The plan's seat floor (`minimumSeats` in the plan catalog) for a price,
 * found through the plan the price is configured for; 1 for any price that
 * is not a catalog plan's.
 */
export function minimumSeatsForPrice(priceId: string): number {
  const planType = listPlanPriceEntries().find(
    (entry) => entry.priceId === priceId
  )?.planType;
  if (!planType) return 1;
  const plan = (catalog as { plans: CatalogEntry[] }).plans.find(
    (entry) => entry.id === planType || entry.aliases?.includes(planType)
  );
  const minimum = plan?.minimumSeats;
  return typeof minimum === "number" && minimum >= 1 ? minimum : 1;
}

/**
 * The prices one portal configuration can hold for this customer, from the
 * customer's live subscriptions. A configuration may list one price per
 * product and interval, and one seat minimum per product, so a price that
 * collides with one already kept is left out. The subscription the portal was
 * opened for goes first, so its prices win every collision. At most
 * `PORTAL_MAX_PRODUCTS` products.
 */
export function selectPortalPrices(
  subscriptions: Stripe.Subscription[],
  preferredSubscriptionId?: string | null
): PortalPrice[] {
  const ordered = [...subscriptions]
    .filter((s) => LIVE_STATUSES.includes(s.status))
    .sort(
      (a, b) =>
        Number(b.id === preferredSubscriptionId) -
        Number(a.id === preferredSubscriptionId)
    );

  const kept: PortalPrice[] = [];
  const products = new Set<string>();

  for (const subscription of ordered) {
    for (const item of subscription.items.data) {
      const price = item.price;
      // Inline (price_data) and archived prices are inactive, and Stripe
      // refuses them in a configuration.
      if (!price?.active || !price.recurring) continue;
      if (kept.some((p) => p.id === price.id)) continue;

      const candidate: PortalPrice = {
        id: price.id,
        product:
          typeof price.product === "string" ? price.product : price.product.id,
        interval: `${price.recurring.interval_count}/${price.recurring.interval}`,
        minimum: minimumSeatsForPrice(price.id),
      };

      const sameProduct = kept.filter((p) => p.product === candidate.product);
      const collides = sameProduct.some(
        (p) =>
          p.interval === candidate.interval || p.minimum !== candidate.minimum
      );
      if (collides) continue;
      if (!sameProduct.length && products.size >= PORTAL_MAX_PRODUCTS) continue;

      products.add(candidate.product);
      kept.push(candidate);
    }
  }

  return kept;
}

/** The identity of a configuration: its prices and their minimums. */
export function portalConfigurationKey(prices: PortalPrice[]): string {
  const canonical = prices
    .map((p) => `${p.id}:${p.minimum}`)
    .sort()
    .join(",");
  return createHash("sha256").update(canonical).digest("hex").slice(0, 40);
}

export class PortalConfigurationService {
  /** Configuration key -> configuration id, resolved once per process. */
  private static cache = new Map<string, Promise<string>>();

  /** Test hook: forget every resolved configuration. */
  static resetCache(): void {
    this.cache.clear();
  }

  /** Drops a cached configuration, e.g. after Stripe rejected it. */
  static forget(key: string): void {
    this.cache.delete(key);
  }

  /**
   * The portal configuration that lets this customer change the quantity of
   * every plan they are subscribed to (within Stripe's limits). Undefined
   * (the account default) whenever anything is missing or fails: the
   * customer always reaches the portal.
   */
  static async resolve(
    customerId: string,
    preferredSubscriptionId?: string | null
  ): Promise<PortalConfiguration | undefined> {
    try {
      const { data } = await stripe.subscriptions.list({
        customer: customerId,
        status: "all",
        limit: 100,
      });
      const prices = selectPortalPrices(data, preferredSubscriptionId);
      if (!prices.length) return undefined;

      const key = portalConfigurationKey(prices);
      let pending = this.cache.get(key);
      if (!pending) {
        pending = this.findOrCreate(key, prices);
        this.cache.set(key, pending);
        // A failure is not cached: the next session tries again.
        pending.catch(() => this.cache.delete(key));
      }
      return { id: await pending, key };
    } catch (err) {
      console.error(
        "Could not resolve a portal configuration; using the default",
        err
      );
      return undefined;
    }
  }

  private static async findOrCreate(
    key: string,
    prices: PortalPrice[]
  ): Promise<string> {
    for await (const config of stripe.billingPortal.configurations.list({
      active: true,
      limit: 100,
    })) {
      if (config.metadata?.[PORTAL_CONFIG_KEY_METADATA] === key) {
        return config.id;
      }
    }

    const defaults = await this.defaultConfiguration();
    const cancel = defaults?.features.subscription_cancel;

    const products: Stripe.BillingPortal.ConfigurationCreateParams.Features.SubscriptionUpdate.Product[] =
      [];
    for (const price of prices) {
      const entry = products.find((p) => p.product === price.product);
      if (entry) {
        entry.prices.push(price.id);
      } else {
        products.push({
          product: price.product,
          prices: [price.id],
          adjustable_quantity: { enabled: true, minimum: price.minimum },
        } as Stripe.BillingPortal.ConfigurationCreateParams.Features.SubscriptionUpdate.Product);
      }
    }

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
        subscription_cancel: cancel
          ? {
              enabled: cancel.enabled,
              mode: cancel.mode,
              proration_behavior: cancel.proration_behavior,
              cancellation_reason: {
                enabled: cancel.cancellation_reason.enabled,
                options: cancel.cancellation_reason.options,
              },
            }
          : { enabled: true, mode: "at_period_end", proration_behavior: "none" },
        subscription_update: {
          enabled: true,
          default_allowed_updates: ["quantity"],
          proration_behavior: "always_invoice",
          products,
        },
      },
      metadata: {
        [PORTAL_CONFIG_KEY_METADATA]: key,
        [PORTAL_CONFIG_PRICES_METADATA]: prices
          .map((p) => `${p.id}:${p.minimum}`)
          .join(",")
          .slice(0, 500),
      },
    });

    return created.id;
  }

  /** The account's default configuration, whose other features each
   *  configuration copies. Undefined if it cannot be read. */
  private static async defaultConfiguration(): Promise<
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

/** Drops null/undefined fields (Stripe rejects explicit nulls on create). */
const compact = <T extends Record<string, unknown>>(obj: T) =>
  Object.fromEntries(
    Object.entries(obj).filter(([, v]) => v !== null && v !== undefined)
  ) as { [K in keyof T]?: NonNullable<T[K]> };
