import cron from "node-cron";
import { KodusNotificationClient } from "../services/KodusNotificationClient";
import { AutoTopUpService } from "../services/AutoTopUpService";
import { OrganizationLicenseService } from "../services/OrganizationLicenseService";
import {
  SAME_TRIAL_SPAN_MS,
  hasEarlierTrialWithinSpan,
  pickOneTrialPerOrganization,
} from "./pickOneTrialPerOrganization";

// Rodar a cada 2 horas
cron.schedule("0 */2 * * *", async () => {
  console.log("Executando cron job para migrar trials expirados para plano gratuito");
  try {
    const migrated = await OrganizationLicenseService.migrateExpiredTrialsToFree();
    console.log(`${migrated} trials expirados migrados para plano gratuito`);
  } catch (error) {
    console.error("Erro ao migrar trials expirados para plano gratuito:", error);
  }
});

// Daily 12:00 UTC sweep: notify orgs whose trial ends in ~7 days or ~1
// day. Strictly additive — wrapped in try/catch so a failed notify
// never affects the existing 2-hourly cleanup cron above.
cron.schedule("0 12 * * *", async () => {
  console.log("Executando cron job de notificações de trial expirando");
  for (const daysAhead of [7, 1]) {
    try {
      const trials =
        await OrganizationLicenseService.findTrialsExpiringInWindow(
          daysAhead
        );
      // One reminder per organization, about its trial that ends first.
      // Skip when another row of the organization, in any status, ended
      // or ends up to 8 days earlier: that trial drives the reminders.
      const candidates = pickOneTrialPerOrganization(trials);
      const otherTrialEnds =
        candidates.length > 0
          ? await OrganizationLicenseService.findTrialEndsForOrganizations(
              candidates.map((trial) => trial.organizationId),
              new Date(
                Math.min(...candidates.map((t) => t.trialEnd.getTime())) -
                  SAME_TRIAL_SPAN_MS
              ),
              new Date(
                Math.max(...candidates.map((t) => t.trialEnd.getTime()))
              )
            )
          : [];
      let organizationsNotified = 0;
      for (const trial of candidates) {
        try {
          if (hasEarlierTrialWithinSpan(trial, otherTrialEnds)) continue;
          await KodusNotificationClient.notifyTrialExpiring({
            organizationId: trial.organizationId,
            teamId: trial.teamId,
            trialEndsAt: trial.trialEnd.toISOString(),
            daysRemaining: daysAhead,
            upgradeUrl: process.env.FRONTEND_URL
              ? `${process.env.FRONTEND_URL}/settings/subscription`
              : undefined,
          });
          organizationsNotified++;
        } catch (perOrganizationError) {
          // Per-organization failure must not abort the loop; the client
          // itself already swallows errors, this is belt-and-suspenders.
          console.error(
            `Erro ao notificar trial expirando: orgId=${trial.organizationId}`,
            perOrganizationError
          );
        }
      }
      console.log("Trial expiring sweep", {
        daysAhead,
        rowsFound: trials.length,
        organizationsNotified,
      });
    } catch (error) {
      console.error(
        `Erro ao buscar trials expirando em ${daysAhead} dias:`,
        error
      );
    }
  }
});

// A capped wallet can exhaust its balance, leaving no new debit to trigger
// a top-up after the UTC month resets. The debit row lock claims each retry.
cron.schedule("*/5 * * * *", async () => {
  try {
    await AutoTopUpService.resumeCappedWallets();
  } catch (error) {
    console.error("Auto top-up monthly-limit sweep failed", {message: error instanceof Error ? error.message : "Unknown sweep error"});
  }
}, { timezone: "UTC", noOverlap: true });
