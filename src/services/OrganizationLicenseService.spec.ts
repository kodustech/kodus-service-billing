import "reflect-metadata";

// --- isolate the module under test from DB/side-effectful imports ---
const txRepo = {
    findOne: jest.fn(),
    save: jest.fn(async (x: unknown) => x),
};

jest.mock("../config/database", () => ({
    AppDataSource: {
        transaction: jest.fn(async (cb: (m: unknown) => unknown) =>
            cb({ getRepository: () => txRepo }),
        ),
    },
}));
jest.mock("../repositories/OrganizationLicenseRepository", () => ({
    OrganizationLicenseRepository: {
        findOne: jest.fn(),
        create: jest.fn((x: unknown) => x),
        save: jest.fn(async (x: unknown) => x),
    },
}));
jest.mock("../repositories/ConnectionLicenseRepository", () => ({
    ConnectionLicenseRepository: {},
}));
jest.mock("../repositories/UserLicenseRepository", () => ({
    UserLicenseRepository: {},
}));
jest.mock("../config/utils/cache", () => ({ clearCacheByPrefix: jest.fn() }));
jest.mock("../config/utils/urlBuilder", () => ({ buildKodusApiUrl: jest.fn() }));
jest.mock("axios", () => ({ post: jest.fn() }));

import {
    OrganizationLicenseService,
    normalizeTrialCredits,
} from "./OrganizationLicenseService";
import { OrganizationLicenseRepository } from "../repositories/OrganizationLicenseRepository";
import { SubscriptionStatus, TrialCreditTier } from "../entities/OrganizationLicense";

const futureTrialEnd = () => new Date(Date.now() + 86_400_000);

describe("normalizeTrialCredits", () => {
    it("LEGACY (null total): no change, all credit fields stay null", () => {
        const lic: any = {
            trialReviewCreditsTotal: null,
            trialReviewCreditsUsed: null,
            trialReviewCreditsRemaining: null,
            planType: "teams_byok",
        };

        expect(normalizeTrialCredits(lic)).toBe(false);
        expect(lic.trialReviewCreditsTotal).toBeNull();
        expect(lic.trialReviewCreditsUsed).toBeNull();
        expect(lic.trialReviewCreditsRemaining).toBeNull();
    });

    it("credited trial: derives used=0, remaining=total, tier=base, arrays", () => {
        const lic: any = {
            trialReviewCreditsTotal: 5,
            planType: "teams_byok",
        };

        expect(normalizeTrialCredits(lic)).toBe(true);
        expect(lic.trialReviewCreditsUsed).toBe(0);
        expect(lic.trialReviewCreditsRemaining).toBe(5);
        expect(lic.trialCreditTier).toBe(TrialCreditTier.BASE);
        expect(Array.isArray(lic.trialUnlocks)).toBe(true);
        expect(Array.isArray(lic.trialReviewCreditUsageKeys)).toBe(true);
    });

    it("clamps a negative used to 0", () => {
        const lic: any = {
            trialReviewCreditsTotal: 5,
            trialReviewCreditsUsed: -3,
            trialReviewCreditsRemaining: 5,
            trialCreditTier: "base",
            trialUnlocks: [],
            trialReviewCreditUsageKeys: [],
        };

        normalizeTrialCredits(lic);
        expect(lic.trialReviewCreditsUsed).toBe(0);
    });
});

describe("OrganizationLicenseService.consumeTrialReviewCredit", () => {
    const baseTrial = () => ({
        subscriptionStatus: SubscriptionStatus.TRIAL,
        planType: "teams_byok",
        trialEnd: futureTrialEnd(),
        trialReviewCreditsTotal: 5,
        trialReviewCreditsUsed: 2,
        trialReviewCreditsRemaining: 3,
        trialCreditTier: "base",
        trialUnlocks: [],
        trialReviewCreditUsageKeys: [] as string[],
    });

    beforeEach(() => txRepo.findOne.mockReset());

    it("consumes one credit and records the usageKey", async () => {
        const lic = baseTrial();
        txRepo.findOne.mockResolvedValue(lic);

        const r = await OrganizationLicenseService.consumeTrialReviewCredit(
            "org",
            "team",
            "repo:1",
        );

        expect(r.allowed).toBe(true);
        expect(lic.trialReviewCreditsRemaining).toBe(2);
        expect(lic.trialReviewCreditsUsed).toBe(3);
        expect(lic.trialReviewCreditUsageKeys).toContain("repo:1");
    });

    it("is idempotent for a repeated usageKey (no second decrement)", async () => {
        const lic = { ...baseTrial(), trialReviewCreditUsageKeys: ["repo:1"] };
        txRepo.findOne.mockResolvedValue(lic);

        const r = await OrganizationLicenseService.consumeTrialReviewCredit(
            "org",
            "team",
            "repo:1",
        );

        expect(r.allowed).toBe(true);
        expect(r.alreadyConsumed).toBe(true);
        expect(lic.trialReviewCreditsRemaining).toBe(3);
        expect(lic.trialReviewCreditsUsed).toBe(2);
    });

    it("blocks when credits are exhausted", async () => {
        const lic = {
            ...baseTrial(),
            trialReviewCreditsUsed: 5,
            trialReviewCreditsRemaining: 0,
        };
        txRepo.findOne.mockResolvedValue(lic);

        const r = await OrganizationLicenseService.consumeTrialReviewCredit(
            "org",
            "team",
            "repo:9",
        );

        expect(r.allowed).toBe(false);
        expect(r.reason).toBe("TRIAL_REVIEW_CREDITS_EXHAUSTED");
    });

    it("allows a LEGACY trial (null credits) without gating", async () => {
        const lic = {
            ...baseTrial(),
            trialReviewCreditsTotal: null,
            trialReviewCreditsUsed: null,
            trialReviewCreditsRemaining: null,
        };
        txRepo.findOne.mockResolvedValue(lic);

        const r = await OrganizationLicenseService.consumeTrialReviewCredit(
            "org",
            "team",
            "repo:9",
        );

        expect(r.allowed).toBe(true);
        expect(r.reason).toBe("LEGACY_TRIAL");
    });

    it("allows when not a trial (e.g. active plan)", async () => {
        txRepo.findOne.mockResolvedValue({
            subscriptionStatus: SubscriptionStatus.ACTIVE,
        });

        const r = await OrganizationLicenseService.consumeTrialReviewCredit(
            "org",
            "team",
        );

        expect(r.allowed).toBe(true);
    });
});

describe("OrganizationLicenseService.createTrialLicense", () => {
    const repo = OrganizationLicenseRepository as unknown as {
        findOne: jest.Mock;
        create: jest.Mock;
        save: jest.Mock;
    };

    it("seeds a new trial with the included credits", async () => {
        repo.findOne.mockResolvedValue(null);

        const license = await OrganizationLicenseService.createTrialLicense(
            "org",
            "team",
        );

        expect(license.trialReviewCreditsTotal).toBe(5);
        expect(license.trialReviewCreditsRemaining).toBe(5);
        expect(license.trialReviewCreditsUsed).toBe(0);
        expect(license.trialCreditTier).toBe(TrialCreditTier.BASE);
        expect(Array.isArray(license.trialUnlocks)).toBe(true);
    });

    describe("trial length", () => {
        const original = process.env.TRIAL_DURATION;
        afterEach(() => {
            if (original === undefined) delete process.env.TRIAL_DURATION;
            else process.env.TRIAL_DURATION = original;
        });

        const daysUntil = (d: Date) =>
            Math.round((d.getTime() - Date.now()) / 86_400_000);

        it.each([
            ["7", 7],
            [undefined, 14],
            ["abc", 14],
            ["0", 14],
            ["365", 365],
            ["2592000", 14],
        ])("TRIAL_DURATION=%s stamps a trialEnd %i days out", async (env, days) => {
            if (env === undefined) delete process.env.TRIAL_DURATION;
            else process.env.TRIAL_DURATION = env;
            repo.findOne.mockResolvedValue(null);

            const license = await OrganizationLicenseService.createTrialLicense(
                "org",
                "team",
            );

            expect(daysUntil(license.trialEnd)).toBe(days);
        });
    });
});

describe("OrganizationLicenseService.getTrialTerms", () => {
    const original = process.env.TRIAL_DURATION;
    afterEach(() => {
        if (original === undefined) delete process.env.TRIAL_DURATION;
        else process.env.TRIAL_DURATION = original;
    });

    it("reports the length a trial started now gets, read on every call", () => {
        process.env.TRIAL_DURATION = "7";
        expect(OrganizationLicenseService.getTrialTerms()).toEqual({
            trialDays: 7,
            trialReviewCreditsIncluded: 5,
        });

        process.env.TRIAL_DURATION = "21";
        expect(OrganizationLicenseService.getTrialTerms().trialDays).toBe(21);
    });

    it("reads the included reviews on every call too, and stamps the same number on a new trial", async () => {
        const originalCredits = process.env.TRIAL_REVIEW_CREDITS_INCLUDED;
        process.env.TRIAL_REVIEW_CREDITS_INCLUDED = "0";
        try {
            expect(
                OrganizationLicenseService.getTrialTerms()
                    .trialReviewCreditsIncluded,
            ).toBe(0);

            (OrganizationLicenseRepository.findOne as jest.Mock).mockResolvedValue(null);
            const license = await OrganizationLicenseService.createTrialLicense(
                "org",
                "team",
            );
            expect(license.trialReviewCreditsTotal).toBe(0);
            expect(license.trialReviewCreditsRemaining).toBe(0);
        } finally {
            if (originalCredits === undefined)
                delete process.env.TRIAL_REVIEW_CREDITS_INCLUDED;
            else process.env.TRIAL_REVIEW_CREDITS_INCLUDED = originalCredits;
        }
    });

    it("falls back to 14 days on the same values createTrialLicense rejects", () => {
        process.env.TRIAL_DURATION = "2592000";
        expect(OrganizationLicenseService.getTrialTerms().trialDays).toBe(14);
    });
});

describe("OrganizationLicenseService.validateLicense", () => {
    const repo = OrganizationLicenseRepository as unknown as {
        findOne: jest.Mock;
    };

    it("returns a running trial's window: trialStart is when the license was created", async () => {
        const createdAt = new Date("2026-11-20T10:00:00Z");
        const trialEnd = futureTrialEnd();
        repo.findOne.mockResolvedValue({
            organizationId: "org",
            teamId: "team",
            subscriptionStatus: SubscriptionStatus.TRIAL,
            planType: "teams_managed",
            createdAt,
            trialEnd,
            trialReviewCreditsTotal: null,
        });

        const result = await OrganizationLicenseService.validateLicense(
            "org",
            "team",
        );

        expect(result.subscriptionStatus).toBe(SubscriptionStatus.TRIAL);
        expect(result.trialStart).toEqual(createdAt);
        expect(result.trialEnd).toEqual(trialEnd);
    });
});

describe("OrganizationLicenseService.recalculateTrialUnlocks", () => {
    beforeEach(() => txRepo.findOne.mockReset());

    it("leaves a LEGACY trial (null credits) unlimited — unlock signals never coerce null to a number", async () => {
        const lic = {
            subscriptionStatus: SubscriptionStatus.TRIAL,
            planType: "teams_byok",
            trialEnd: futureTrialEnd(),
            trialReviewCreditsTotal: null,
            trialReviewCreditsUsed: null,
            trialReviewCreditsRemaining: null,
            trialUnlocks: [],
            trialReviewCreditUsageKeys: [],
        };
        txRepo.findOne.mockResolvedValue(lic);

        const r = await OrganizationLicenseService.recalculateTrialUnlocks(
            "org",
            "team",
            {
                companyEmailVerified: true,
                workspaceMembersCount: 5,
                codeHostMembersCount: 20,
            },
        );

        // The legacy NULL marker must survive — no credits assigned, no save.
        expect(r.trialReviewCreditsTotal ?? null).toBeNull();
        expect(lic.trialReviewCreditsTotal).toBeNull();
        expect(txRepo.save).not.toHaveBeenCalled();
    });

    it("reports an expired trial as invalid (not an active trial)", async () => {
        txRepo.findOne.mockResolvedValue({
            subscriptionStatus: SubscriptionStatus.TRIAL,
            planType: "teams_byok",
            trialEnd: new Date(Date.now() - 86_400_000),
            trialReviewCreditsTotal: 5,
            trialReviewCreditsRemaining: 5,
            trialUnlocks: [],
            trialReviewCreditUsageKeys: [],
        });

        const r = await OrganizationLicenseService.recalculateTrialUnlocks(
            "org",
            "team",
            {},
        );

        expect(r.valid).toBe(false);
    });
});
