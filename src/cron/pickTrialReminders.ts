import {
  OrganizationLicense,
  PlanType,
  SubscriptionStatus,
} from "../entities/OrganizationLicense";

export type DatedTrial = OrganizationLicense & { trialEnd: Date };
type TrialEnd = Pick<
  OrganizationLicense,
  "organizationId" | "trialEnd" | "subscriptionStatus" | "planType"
>;

/**
 * Only trials count for the grouping: rows still in trial, and rows
 * migrateToFreePlan moved to free_byok when the trial ran out. A team
 * that upgraded to paid keeps its trialEnd, but that row never anchors or
 * silences another team.
 * Known limit (accepted by the owner): a team that chose Free mid-trial is
 * also free_byok and still counts, so it can silence a sibling on trial.
 */
export function countsAsTrial(row: TrialEnd): boolean {
  return (
    row.subscriptionStatus === SubscriptionStatus.TRIAL ||
    row.planType === PlanType.FREE_BYOK
  );
}

/** Trials of one organization that end this close count as one trial. */
export const SAME_TRIAL_SPAN_MS = 8 * 24 * 60 * 60 * 1000;

/**
 * End dates of the organization's trial groups, anchored on the earliest
 * trial. Rows are sorted by trialEnd (trial or migrated to free_byok;
 * paid rows are dropped, see countsAsTrial). The first row is an anchor;
 * every row ending no more than 8 days after the current anchor belongs
 * to it; the first row ending more than 8 days after the anchor becomes
 * the next anchor.
 *
 * Example, teams ending on days 10, 17, 24 and 31: anchors are 10 and 24
 * (17 is within 8 days of 10, 24 is 14 days after 10, 31 is within 8 days
 * of 24). Only anchors send reminders, so a skipped row never silences
 * the next one and trials more than 8 days apart get their own.
 */
export function trialGroupAnchors(trialEnds: TrialEnd[]): number[] {
  const ends = trialEnds
    .filter((row) => !!row.trialEnd && countsAsTrial(row))
    .map((row) => row.trialEnd.getTime())
    .sort((a, b) => a - b);
  const anchors: number[] = [];
  for (const end of ends) {
    const anchor = anchors[anchors.length - 1];
    if (anchor === undefined || end - anchor > SAME_TRIAL_SPAN_MS) {
      anchors.push(end);
    }
  }
  return anchors;
}

/**
 * At most one row per organization from the window's rows: the earliest
 * one that is an anchor of the organization's trial groups (see
 * trialGroupAnchors). `history` holds the organization's rows, any status,
 * ending up to the latest window row; paid ones are ignored. Rows without
 * trialEnd are dropped; on a tie the first row seen wins, so equal ends send one reminder.
 */
export function pickTrialReminders(
  windowRows: OrganizationLicense[],
  history: TrialEnd[]
): DatedTrial[] {
  const historyByOrganization = new Map<string, TrialEnd[]>();
  for (const row of [...history, ...windowRows]) {
    const rows = historyByOrganization.get(row.organizationId) ?? [];
    rows.push(row);
    historyByOrganization.set(row.organizationId, rows);
  }
  const anchorsByOrganization = new Map<string, Set<number>>();
  const picked = new Map<string, DatedTrial>();
  for (const row of windowRows) {
    if (!row.trialEnd) continue;
    let anchors = anchorsByOrganization.get(row.organizationId);
    if (!anchors) {
      anchors = new Set(
        trialGroupAnchors(historyByOrganization.get(row.organizationId)!)
      );
      anchorsByOrganization.set(row.organizationId, anchors);
    }
    if (!anchors.has(row.trialEnd.getTime())) continue;
    const current = picked.get(row.organizationId);
    if (!current || row.trialEnd < current.trialEnd) {
      picked.set(row.organizationId, row as DatedTrial);
    }
  }
  return [...picked.values()];
}
