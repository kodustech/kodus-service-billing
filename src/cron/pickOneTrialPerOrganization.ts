import type { OrganizationLicense } from "../entities/OrganizationLicense";

export type DatedTrial = OrganizationLicense & { trialEnd: Date };

/**
 * One row per organization: the one whose trial ends first. Rows without
 * trialEnd are dropped. On a tie the first row seen wins.
 */
export function pickOneTrialPerOrganization(
  trials: OrganizationLicense[]
): DatedTrial[] {
  const earliest = new Map<string, DatedTrial>();
  for (const trial of trials) {
    if (!trial.trialEnd) continue;
    const current = earliest.get(trial.organizationId);
    if (!current || trial.trialEnd < current.trialEnd) {
      earliest.set(trial.organizationId, trial as DatedTrial);
    }
  }
  return [...earliest.values()];
}

/** Trials of one organization that end this close count as one trial. */
export const SAME_TRIAL_SPAN_MS = 8 * 24 * 60 * 60 * 1000;

/**
 * True when another row of the organization, in any status, has a
 * trialEnd earlier than the candidate's and no more than 8 days before
 * it: that trial already drove (or drives) the reminders. Older rows do
 * not block, so an old trial never silences a new one. Equal ends do not
 * block either; the candidate is already the one row of its group.
 */
export function hasEarlierTrialWithinSpan(
  candidate: DatedTrial,
  others: Array<Pick<OrganizationLicense, "organizationId" | "trialEnd">>
): boolean {
  const end = candidate.trialEnd.getTime();
  return others.some(
    (other) =>
      other.organizationId === candidate.organizationId &&
      !!other.trialEnd &&
      other.trialEnd.getTime() < end &&
      other.trialEnd.getTime() >= end - SAME_TRIAL_SPAN_MS
  );
}
