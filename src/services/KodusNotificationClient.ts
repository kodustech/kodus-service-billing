import axios from "axios";
import { createHmac } from "crypto";

import {
  SIGNATURE_HEADER,
  TIMESTAMP_HEADER,
  sign,
  signaturePayload,
} from "../config/utils/serviceToken";
import { buildKodusApiUrl } from "../config/utils/urlBuilder";

/**
 * Outbound client for triggering customer-facing notifications on the
 * kodus-ai side (e.g. billing.payment_failed, billing.trial_expiring).
 *
 * Design constraints (load-bearing):
 *   - Strictly additive. Every public method swallows all errors so the
 *     calling Stripe webhook / cron path is unaffected when the kodus-ai
 *     API is down, slow, or the env vars aren't configured.
 *   - Signed with the same scheme as the calls this service receives
 *     (`serviceToken.ts`): HMAC-SHA256 over
 *     `METHOD\n/path\n<query>\n<timestamp>\n<raw body>`, in
 *     `x-kodus-signature` + `x-kodus-timestamp`, so a captured signature can
 *     neither be replayed on another route nor after 5 minutes. The secret
 *     is shared (API_BILLING_WEBHOOK_SECRET on kodus-ai,
 *     KODUS_NOTIFICATION_WEBHOOK_SECRET here).
 *   - Bounded timeout (3s) so a hung kodus-ai never holds up the
 *     billing service.
 */
export class KodusNotificationClient {
  private static readonly TIMEOUT_MS = 3_000;

  static async notifyPaymentFailed(input: {
    organizationId: string;
    teamId?: string;
    amount: number;
    currency: string;
    failureReason: string;
    nextRetryAt?: string;
    updatePaymentUrl?: string;
  }): Promise<void> {
    await this.post("payment-failed", input);
  }

  static async notifyTrialExpiring(input: {
    organizationId: string;
    teamId?: string;
    trialEndsAt: string;
    daysRemaining: number;
    upgradeUrl?: string;
  }): Promise<void> {
    await this.post("trial-expiring", input);
  }

  static async notifyPlanChanged(input: {
    organizationId: string;
    teamId?: string;
    /** Set when the plan belongs to one Git connection of the workspace. */
    connectionId?: string;
    planType?: string;
    subscriptionStatus?: string;
  }): Promise<void> {
    await this.post("plan-changed", input);
  }

  /** A credit pack was paid for and applied to the ledger. */
  static async notifyCreditsPurchased(input: {
    organizationId: string;
    teamId?: string;
    creditUsd: number;
    balanceUsd: number;
  }): Promise<void> {
    await this.post("credits-purchased", input);
  }

  /** Balance crossed the low threshold (or hit zero: `exhausted`). One shot
   *  per crossing — the ledger re-arms it on the next top-up. */
  static async notifyCreditsLow(input: {
    organizationId: string;
    teamId?: string;
    balanceUsd: number;
    thresholdUsd: number;
    exhausted: boolean;
    /** Set when an automatic top-up was attempted and the card failed. */
    autoTopUpError?: string;
  }): Promise<void> {
    await this.post("credits-low", input);
  }

  /** A seat's license was assigned or released. kodus-ai writes it to the
   *  org's activity log as "User Enabled" / "User Disabled". */
  static async notifyUserStatusChanged(input: {
    organizationId: string;
    teamId: string;
    gitId: string;
    gitTool: string;
    licenseStatus: "active" | "inactive";
    editedBy: { email: string; userId: string };
    userName?: string;
  }): Promise<void> {
    await this.post("user-status-changed", input, {
      path: this.USER_STATUS_FALLBACK_PATH,
      signing: "request",
    });
  }

  /** Served by the kodus-ai API. Never put "webhook" in it: the kodus-ai ALB
   *  routes every `*\/webhook*` path to its webhooks ingestion service. */
  private static readonly PATH_PREFIX = "/billing/events";

  /** Pre-kodus-ai#2007 receiver on the webhooks service. Tried once when
   *  the API rejects the call before its handler runs, so the two deploys
   *  can land in any order or be rolled back independently. Drop it (and
   *  FALLBACK_STATUSES) once kodus-ai removes the legacy controller. */
  private static readonly LEGACY_PATH_PREFIX = "/billing/webhook";

  /** The route seat changes used before /billing/events/user-status-changed
   *  (kodus-ai#3021), signed with the same scheme. Same fallback rule as the
   *  legacy receiver; drop it once that route is deployed everywhere. */
  private static readonly USER_STATUS_FALLBACK_PATH = "/user-log/status-change";

  /** Answers that mean the API handler never ran, so nothing was emitted
   *  and the legacy receiver can take the same bytes: 404 (route not
   *  deployed yet), 401 (signature/timestamp rejected, e.g. clock skew on
   *  this side — the legacy receiver does not read the timestamp), 500 (the
   *  API's billing secret or raw-body capture is missing) and 502/503 (the
   *  ALB has no healthy API target during a deploy or crash). 504 stays out
   *  on purpose: the handler may have run and only the response was lost,
   *  so a retry could emit twice. */
  private static readonly FALLBACK_STATUSES = new Set([
    404, 401, 500, 502, 503,
  ]);

  private static async post(
    event: string,
    body: Record<string, unknown>,
    fallback: { path: string; signing: "body" | "request" } = {
      path: `${this.LEGACY_PATH_PREFIX}/${event}`,
      signing: "body",
    }
  ): Promise<void> {
    let attemptedPath: string | undefined;
    try {
      const path = `${this.PATH_PREFIX}/${event}`;
      // Logged instead of the URL: host and port come from the environment.
      attemptedPath = path;
      const url = buildKodusApiUrl(path);
      if (!url) {
        console.error(
          `KodusNotificationClient: ${event} not sent to ${path}: API_BILLING_HOSTNAME_API_ORCHESTRATOR / API_BILLING_PORT_API_ORCHESTRATOR not configured`
        );
        return;
      }

      const secret = process.env.KODUS_NOTIFICATION_WEBHOOK_SECRET;
      if (!secret) {
        console.error(
          `KodusNotificationClient: ${event} not sent to ${path}: KODUS_NOTIFICATION_WEBHOOK_SECRET not configured`
        );
        return;
      }

      const rawBody = JSON.stringify(body);

      const send = (target: string, headers: Record<string, string>) =>
        axios.post(target, rawBody, {
          headers: { "Content-Type": "application/json", ...headers },
          timeout: this.TIMEOUT_MS,
          // Don't transform — body is already a string and signature is
          // computed over exactly that string.
          transformRequest: [(data) => data],
        });
      const signed = (target: string) => {
        const timestamp = String(Date.now());
        return {
          [SIGNATURE_HEADER]: sign(
            secret,
            signaturePayload("POST", target, "", timestamp, rawBody)
          ),
          [TIMESTAMP_HEADER]: timestamp,
        };
      };

      try {
        await send(url, signed(path));
      } catch (error) {
        const fallbackUrl = buildKodusApiUrl(fallback.path);
        const status = axios.isAxiosError(error)
          ? error.response?.status
          : undefined;
        if (
          !fallbackUrl ||
          status === undefined ||
          !this.FALLBACK_STATUSES.has(status)
        ) {
          throw error;
        }
        // Keep the primary rejection visible even when the fallback lands.
        console.warn(
          `KodusNotificationClient: ${event} rejected by ${path} (${status}), retrying ${fallback.path}`
        );
        attemptedPath = fallback.path;
        await send(
          fallbackUrl,
          fallback.signing === "request"
            ? signed(fallback.path)
            : {
                // The legacy receiver verifies an HMAC over the body alone.
                [SIGNATURE_HEADER]: createHmac("sha256", secret)
                  .update(rawBody)
                  .digest("hex"),
              }
        );
      }
    } catch (error) {
      // Hard rule: never let an outbound notification failure bubble
      // back into Stripe webhook handlers or trial-expiring cron runs.
      // Log the target and status so a drop is diagnosable.
      const status = axios.isAxiosError(error)
        ? error.response?.status
        : undefined;
      console.error(
        `KodusNotificationClient: failed to deliver ${event} to ${
          attemptedPath ?? "kodus-ai"
        } (${status ?? "no response"})`,
        error instanceof Error ? error.message : error
      );
    }
  }
}
