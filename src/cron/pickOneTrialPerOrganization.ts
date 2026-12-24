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
