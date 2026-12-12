import { OrganizationLicenseRepository } from "../repositories/OrganizationLicenseRepository";
import { UserLicenseRepository } from "../repositories/UserLicenseRepository";
import {
    OrganizationLicense,
    SubscriptionStatus,
    PlanType,
    TrialCreditTier,
    TrialUnlock,
    TrialUnlockStatus,
} from "../entities/OrganizationLicense";
import { UserLicense, GitTool, LicenseStatus } from "../entities/UserLicense";
import { Between, In, IsNull, LessThan } from "typeorm";
import { ConnectionLicenseRepository } from "../repositories/ConnectionLicenseRepository";
import { ConnectionLicenseService, SeatPool } from "./ConnectionLicenseService";
import { clearCacheByPrefix } from "../config/utils/cache";
import { buildLogApiUrl } from "../config/utils/urlBuilder";
import {
    SIGNATURE_HEADER,
    TIMESTAMP_HEADER,
    WEBHOOK_SECRET_ENV,
    sign,
    signaturePayload,
} from "../config/utils/serviceToken";
import axios from "axios";
import { AppDataSource } from "../config/database";
import { KodusNotificationClient } from "./KodusNotificationClient";

export type TrialTerms = {
    trialDays: number;
    trialReviewCreditsIncluded: number;
};

const DEFAULT_TRIAL_DAYS = 14;
const MAX_TRIAL_DAYS = 365;
const DEFAULT_TRIAL_REVIEW_CREDITS = 5;

/**
 * What a trial started now gets, read from env on every call so the license
 * createTrialLicense stamps and the terms /trial-terms reports cannot diverge.
 *
 * TRIAL_DURATION is the key the deploy scripts fetch from SSM
 * (scripts/fetch-env.*.sh). A value outside 1..365 days (missing, non-numeric,
 * or in the wrong unit, e.g. seconds) falls back to 14 so a bad env never
 * stamps a past, invalid or effectively permanent trial.
 * TRIAL_REVIEW_CREDITS_INCLUDED falls back to 5 when non-numeric: NaN would
 * reach trialReviewCreditsTotal (credits never exhaust) and Postgres rejects
 * NaN on the integer column. Negative values clamp to 0.
 */
export const trialTermsFromEnv = (): TrialTerms => {
    const rawDays = parseInt(
        process.env.TRIAL_DURATION || String(DEFAULT_TRIAL_DAYS),
        10,
    );
    const rawCredits = parseInt(
        process.env.TRIAL_REVIEW_CREDITS_INCLUDED ||
            String(DEFAULT_TRIAL_REVIEW_CREDITS),
        10,
    );
    return {
        trialDays:
            Number.isNaN(rawDays) || rawDays < 1 || rawDays > MAX_TRIAL_DAYS
                ? DEFAULT_TRIAL_DAYS
                : rawDays,
        trialReviewCreditsIncluded: Number.isNaN(rawCredits)
            ? DEFAULT_TRIAL_REVIEW_CREDITS
            : Math.max(0, rawCredits),
    };
};

const isByokPlan = (planType?: PlanType): boolean =>
    Boolean(planType && planType.includes("byok"));

type TrialUnlockSignals = {
    companyEmailVerified?: boolean;
    workspaceMembersCount?: number;
    codeHostMembersCount?: number;
    byok?: boolean;
};

const TRIAL_UNLOCK_REWARDS = {
    company_email: 5,
    team_setup: 5,
    code_org_10_plus: 20,
};

const defaultTrialUnlocks = (planType?: PlanType): TrialUnlock[] => [
    {
        key: "company_email",
        status: TrialUnlockStatus.LOCKED,
        rewardCredits: TRIAL_UNLOCK_REWARDS.company_email,
        title: "Use a company email",
        description:
            "A confirmed work email helps us qualify the trial automatically.",
    },
    {
        key: "team_setup",
        status: TrialUnlockStatus.LOCKED,
        rewardCredits: TRIAL_UNLOCK_REWARDS.team_setup,
        title: "Invite 3 teammates",
        description:
            "Add teammates so the trial reflects a real review workflow.",
    },
    {
        key: "code_org_10_plus",
        status: TrialUnlockStatus.LOCKED,
        rewardCredits: TRIAL_UNLOCK_REWARDS.code_org_10_plus,
        title: "Connect a 10+ developer code org",
        description:
            "Connect the organization, not only a personal account, so we can evaluate team fit.",
    },
    {
        key: "byok",
        status: isByokPlan(planType)
            ? TrialUnlockStatus.COMPLETED
            : TrialUnlockStatus.AVAILABLE,
        title: "Connect BYOK",
        description: "Use your own AI key. Reviews no longer use Kodus-paid PRs.",
    },
    {
        key: "manual_extension",
        status: TrialUnlockStatus.AVAILABLE,
        title: "Request more trial PR reviews",
        description:
            "Ask Kodus to review your trial signals and extend the evaluation manually.",
    },
];

const mergeTrialUnlocks = (
    existingUnlocks: TrialUnlock[] | undefined,
    planType?: PlanType,
): TrialUnlock[] => {
    const existingByKey = new Map(
        (existingUnlocks ?? []).map((unlock) => [unlock.key, unlock]),
    );
    const legacyKeyMap: Record<string, string> = {
        multi_author_review: "code_org_10_plus",
        manual: "manual_extension",
    };

    for (const unlock of existingUnlocks ?? []) {
        const currentKey = legacyKeyMap[unlock.key];

        if (currentKey && !existingByKey.has(currentKey)) {
            existingByKey.set(currentKey, { ...unlock, key: currentKey });
        }
    }

    return defaultTrialUnlocks(planType).map((defaultUnlock) => {
        const existingUnlock = existingByKey.get(defaultUnlock.key);

        if (!existingUnlock) return defaultUnlock;

        return {
            ...defaultUnlock,
            ...existingUnlock,
            title: defaultUnlock.title,
            description: defaultUnlock.description,
            rewardCredits:
                defaultUnlock.rewardCredits ?? existingUnlock.rewardCredits,
        };
    });
};

export const normalizeTrialCredits = (
    license: OrganizationLicense,
): boolean => {
    // Legacy trials (created before the credit model) have a NULL total. They
    // must keep the old unlimited-reviews behavior, so never bootstrap credits
    // onto them — leave every credit field untouched.
    if (license.trialReviewCreditsTotal == null) {
        return false;
    }

    let changed = false;

    const trialReviewCreditsUsed = Math.max(
        0,
        license.trialReviewCreditsUsed || 0,
    );

    if (license.trialReviewCreditsUsed !== trialReviewCreditsUsed) {
        license.trialReviewCreditsUsed = trialReviewCreditsUsed;
        changed = true;
    }

    const trialReviewCreditsRemaining = Math.max(
        0,
        license.trialReviewCreditsRemaining ??
            license.trialReviewCreditsTotal - trialReviewCreditsUsed,
    );

    if (license.trialReviewCreditsRemaining !== trialReviewCreditsRemaining) {
        license.trialReviewCreditsRemaining = trialReviewCreditsRemaining;
        changed = true;
    }

    if (!license.trialCreditTier) {
        license.trialCreditTier = TrialCreditTier.BASE;
        changed = true;
    }

    const normalizedUnlocks = mergeTrialUnlocks(
        Array.isArray(license.trialUnlocks) ? license.trialUnlocks : [],
        license.planType,
    );

    if (
        JSON.stringify(license.trialUnlocks ?? []) !==
        JSON.stringify(normalizedUnlocks)
    ) {
        license.trialUnlocks = normalizedUnlocks;
        changed = true;
    }

    if (!Array.isArray(license.trialReviewCreditUsageKeys)) {
        license.trialReviewCreditUsageKeys = [];
        changed = true;
    }

    return changed;
};

/** Higher is better: a valid plan beats an invalid one, then by tier. */
const planRank = (license: {
    valid: boolean;
    planType?: PlanType;
    subscriptionStatus?: SubscriptionStatus;
}): number => {
    if (!license.valid) return 0;
    if (license.subscriptionStatus === SubscriptionStatus.TRIAL) return 2;
    const plan = license.planType ?? "";
    if (plan.startsWith("enterprise")) return 5;
    if (plan.startsWith("teams")) return 4;
    if (plan === PlanType.FREE_BYOK) return 1;
    return 1;
};

type SeatRequest = {
    gitId: string;
    gitTool: GitTool;
    gitHost?: string;
    licenseStatus: LicenseStatus;
};

/** The seats of one pool: a connection's licence, or the workspace row. */
const seatScope = (pool: SeatPool) =>
    pool.connection
        ? { connectionLicenseId: pool.connection.id }
        : {
              organizationLicenseId: pool.workspace.id,
              connectionLicenseId: IsNull(),
          };

/**
 * Whether a pool's seats count: a connection's only while its licence exists
 * and is valid. The workspace row's own status is checked by its callers.
 */
const holdsSeats = (pool: SeatPool) =>
    !pool.connection ||
    (Boolean(pool.connection.id) &&
        ConnectionLicenseService.describe(pool.workspace, pool.connection).valid);

const buildTrialCreditPayload = (license: OrganizationLicense) => ({
    byok: isByokPlan(license.planType),
    trialReviewCreditsTotal: license.trialReviewCreditsTotal,
    trialReviewCreditsUsed: license.trialReviewCreditsUsed,
    trialReviewCreditsRemaining: license.trialReviewCreditsRemaining,
    trialCreditTier: license.trialCreditTier,
    trialUnlocks: license.trialUnlocks,
});

export class OrganizationLicenseService {
    /**
     * What a trial started now gets: its length and the Kodus-paid reviews.
     * For screens shown before the trial exists; a running trial reads its
     * own trialStart/trialEnd and credit fields instead.
     */
    static getTrialTerms(): TrialTerms {
        return trialTermsFromEnv();
    }

    static async createTrialLicense(
        organizationId: string,
        teamId: string,
        planType: PlanType = PlanType.TEAMS_MANAGED,
    ): Promise<OrganizationLicense> {
        // Verifica se já existe uma licença para essa organização e time
        const existingLicense = await OrganizationLicenseRepository.findOne({
            where: { organizationId, teamId },
        });

        if (existingLicense) {
            throw new Error(
                "Já existe uma licença para esta organização e time",
            );
        }

        const terms = trialTermsFromEnv();
        const trialEnd = new Date();
        trialEnd.setDate(trialEnd.getDate() + terms.trialDays);

        const license = OrganizationLicenseRepository.create({
            organizationId,
            teamId,
            subscriptionStatus: SubscriptionStatus.TRIAL,
            planType,
            trialEnd,
            trialReviewCreditsTotal: terms.trialReviewCreditsIncluded,
            trialReviewCreditsUsed: 0,
            trialReviewCreditsRemaining: terms.trialReviewCreditsIncluded,
            trialCreditTier: TrialCreditTier.BASE,
            trialUnlocks: defaultTrialUnlocks(planType),
            trialReviewCreditUsageKeys: [],
            totalLicenses: 0,
            assignedLicenses: 0,
        });

        const savedLicense = await OrganizationLicenseRepository.save(license);

        // Limpar cache para garantir que as consultas futuras obtenham dados atualizados
        clearCacheByPrefix("org-license");
        clearCacheByPrefix("user-license");
        clearCacheByPrefix("users-license");

        return savedLicense;
    }

    static async assignLicensesToUsers(
        organizationId: string,
        teamId: string,
        users: SeatRequest[],
        connectionId?: string,
    ): Promise<{
        successful: UserLicense[];
        failed: Array<{ user: SeatRequest; error: string }>;
    }> {
        const pool = await ConnectionLicenseService.resolve(
            organizationId,
            teamId,
            connectionId,
            { create: true },
        );
        const orgLicense = pool?.connection ?? pool?.workspace;

        if (!pool || !orgLicense) {
            throw new Error("Organização não possui licença ativa ou trial");
        }

        if (pool.connection) {
            if (
                !ConnectionLicenseService.describe(pool.workspace, pool.connection)
                    .valid
            ) {
                throw new Error("Esta conexão não possui licença ativa");
            }
        } else if (
            ![SubscriptionStatus.ACTIVE, SubscriptionStatus.TRIAL].includes(
                pool.workspace.subscriptionStatus,
            )
        ) {
            throw new Error("Organização não possui licença ativa ou trial");
        }

        // Se estiver em trial, verificar se não expirou
        if (
            !pool.connection &&
            pool.workspace.subscriptionStatus === SubscriptionStatus.TRIAL
        ) {
            const now = new Date();
            if (pool.workspace.trialEnd && now > pool.workspace.trialEnd) {
                await this.migrateToFreePlan(organizationId, teamId);
                throw new Error(
                    "A licença trial desta organização expirou e ela foi migrada para o plano gratuito",
                );
            }
        }

        // Verificar licenças existentes para os usuários
        const existingLicenses = await UserLicenseRepository.find({
            where: {
                git_id: In(users.map((u) => u.gitId)),
                ...seatScope(pool),
            },
        });

        // Mapear usuários que já têm licença
        const existingLicenseMap = new Map(
            existingLicenses.map((license) => [license.git_id, license]),
        );

        // Verificar licenças disponíveis
        const activeUserLicenses = await UserLicenseRepository.count({
            where: {
                ...seatScope(pool),
                licenseStatus: LicenseStatus.ACTIVE,
            },
        });

        let licencasDisponiveis = orgLicense.totalLicenses - activeUserLicenses;


        const results = {
            successful: [] as UserLicense[],
            failed: [] as Array<{ user: SeatRequest; error: string }>,
        };

        // Processar usuários existentes primeiro (atualizações)
        for (const user of users) {
            const existingLicense = existingLicenseMap.get(user.gitId);
            if (existingLicense) {
                try {
                    // Se estamos desativando uma licença, liberar uma vaga
                    if (
                        existingLicense.licenseStatus ===
                            LicenseStatus.ACTIVE &&
                        user.licenseStatus === LicenseStatus.INACTIVE
                    ) {
                        orgLicense.assignedLicenses--;
                        licencasDisponiveis++;
                    }
                    // Se estamos reativando uma licença, verificar disponibilidade
                    else if (
                        existingLicense.licenseStatus ===
                            LicenseStatus.INACTIVE &&
                        user.licenseStatus === LicenseStatus.ACTIVE
                    ) {
                        if (licencasDisponiveis <= 0) {
                            results.failed.push({
                                user,
                                error: "Não há licenças disponíveis para reativar este usuário",
                            });
                            continue;
                        }
                        orgLicense.assignedLicenses++;
                        licencasDisponiveis--;
                    } else {
                        results.failed.push({
                            user,
                            error: "Não é possível reativar uma licença que não está desativada",
                        });
                        continue;
                    }

                    // Atualizar a licença existente com os novos dados
                    existingLicense.git_tool = user.gitTool;
                    // A reactivated seat counts as assigned now, so a later
                    // seat release (most recently assigned first) sees it so.
                    if (
                        existingLicense.licenseStatus === LicenseStatus.INACTIVE &&
                        user.licenseStatus === LicenseStatus.ACTIVE
                    ) {
                        existingLicense.assignedAt = new Date();
                    }
                    existingLicense.licenseStatus = user.licenseStatus;
                    if (user.gitHost) existingLicense.git_host = user.gitHost;

                    const updatedLicense =
                        await UserLicenseRepository.save(existingLicense);
                    results.successful.push(updatedLicense);
                } catch (error) {
                    results.failed.push({
                        user,
                        error:
                            error instanceof Error
                                ? error.message
                                : "Erro ao atualizar licença existente",
                    });
                }
            } else if (user.licenseStatus === LicenseStatus.ACTIVE) {
                // Se não há mais licenças disponíveis, falhar os usuários restantes
                if (licencasDisponiveis <= 0) {
                    results.failed.push({
                        user,
                        error: "Não há mais licenças disponíveis",
                    });
                    continue;
                }

                try {
                    // Criar nova licença para o usuário
                    const userLicense = UserLicenseRepository.create({
                        git_id: user.gitId,
                        git_tool: user.gitTool,
                        licenseStatus: user.licenseStatus,
                        assignedAt: new Date(),
                        organizationLicenseId: pool.workspace.id,
                        connectionLicenseId: pool.connection?.id ?? null,
                        git_host: user.gitHost ?? null,
                    });

                    const savedLicense =
                        await UserLicenseRepository.save(userLicense);
                    results.successful.push(savedLicense);

                    // Atualizar contador de licenças atribuídas e disponíveis
                    orgLicense.assignedLicenses++;
                    licencasDisponiveis--;
                } catch (error) {
                    results.failed.push({
                        user,
                        error:
                            error instanceof Error
                                ? error.message
                                : "Erro ao criar nova licença",
                    });
                }
            } else {
                // Criar licença inativa (não consome quota de licenças disponíveis)
                try {
                    const userLicense = UserLicenseRepository.create({
                        git_id: user.gitId,
                        git_tool: user.gitTool,
                        licenseStatus: LicenseStatus.INACTIVE, // Garantir que é INACTIVE
                        assignedAt: new Date(),
                        organizationLicenseId: pool.workspace.id,
                        connectionLicenseId: pool.connection?.id ?? null,
                        git_host: user.gitHost ?? null,
                    });

                    const savedLicense =
                        await UserLicenseRepository.save(userLicense);
                    results.successful.push(savedLicense);
                } catch (error) {
                    results.failed.push({
                        user,
                        error:
                            error instanceof Error
                                ? error.message
                                : "Erro ao criar licença inativa",
                    });
                }
            }
        }

        // Salvar o novo contador de licenças atribuídas
        if (pool.connection) {
            await ConnectionLicenseRepository.save(pool.connection);
        } else {
            await OrganizationLicenseRepository.save(pool.workspace);
        }

        console.log(
            JSON.stringify({
                message: "license_seats_assigned",
                organizationId,
                teamId,
                connectionId: connectionId ?? null,
                connectionLicenseId: pool.connection?.id ?? null,
                successful: results.successful.length,
                failed: results.failed.length,
            }),
        );

        // Limpar cache para garantir que as consultas futuras obtenham dados atualizados
        clearCacheByPrefix("org-license");
        clearCacheByPrefix("user-license");
        clearCacheByPrefix("users-license");

        return results;
    }

    /**
     * Sends each seat change to kodus-ai's activity log
     * (`POST /user-log/status-change`). Never throws: a failure is logged as
     * `user_status_log_failed` with its reason (missing config, HTTP status or
     * network code), and one failed seat does not stop the others.
     */
    static async notifyUserStatusChanges(
        userLicenses: UserLicense[],
        organizationId: string,
        teamId: string,
        editedBy: {
            email: string;
            userId: string;
        },
        userName: string,
    ): Promise<void> {
        const path = "/user-log/status-change";
        const logFailure = (details: Record<string, unknown>) =>
            console.error(
                JSON.stringify({
                    message: "user_status_log_failed",
                    organizationId,
                    teamId,
                    path,
                    ...details,
                }),
            );

        // kodus-ai accepts this callback only when signed with the shared
        // webhook secret, like the /billing/events notifications.
        const secret = (process.env[WEBHOOK_SECRET_ENV] ?? "").trim();
        if (!secret) {
            logFailure({
                reason: `${WEBHOOK_SECRET_ENV} is not configured`,
                seats: userLicenses.length,
            });
            return;
        }

        let apiUrl: string;
        try {
            apiUrl = buildLogApiUrl(path);
        } catch (error) {
            logFailure({
                reason: error instanceof Error ? error.message : String(error),
                seats: userLicenses.length,
            });
            return;
        }

        for (const license of userLicenses) {
            const rawBody = JSON.stringify({
                gitId: license.git_id,
                gitTool: license.git_tool,
                licenseStatus: license.licenseStatus,
                organizationId,
                teamId,
                editedBy,
                userName,
            });
            const timestamp = String(Date.now());

            try {
                await axios.post(apiUrl, rawBody, {
                    headers: {
                        "Content-Type": "application/json",
                        [SIGNATURE_HEADER]: sign(
                            secret,
                            signaturePayload("POST", path, "", timestamp, rawBody),
                        ),
                        [TIMESTAMP_HEADER]: timestamp,
                    },
                    timeout: 3000,
                    // The signature covers exactly this string.
                    transformRequest: [(data) => data],
                });
            } catch (error) {
                logFailure({
                    gitId: license.git_id,
                    status: axios.isAxiosError(error)
                        ? (error.response?.status ?? null)
                        : null,
                    code: axios.isAxiosError(error)
                        ? (error.code ?? null)
                        : null,
                    reason:
                        error instanceof Error ? error.message : String(error),
                });
            }
        }
    }

    // Mantemos o método original para compatibilidade e uso interno
    static async assignLicenseToUser(
        organizationId: string,
        teamId: string,
        userId: string,
        gitId: string,
        gitTool: GitTool,
    ): Promise<UserLicense> {
        const result = await this.assignLicensesToUsers(
            organizationId,
            teamId,
            [
                {
                    gitId,
                    gitTool,
                    licenseStatus: LicenseStatus.ACTIVE,
                },
            ],
        );

        if (result.failed.length > 0) {
            throw new Error(result.failed[0].error);
        }

        return result.successful[0];
    }

    static async checkUserLicense(
        organizationId: string,
        userId: string,
        teamId: string,
        connectionId?: string,
    ): Promise<{ git_id: string; isValid: boolean }> {
        if (connectionId) {
            const pool = await ConnectionLicenseService.resolve(
                organizationId,
                teamId,
                connectionId,
            );
            if (!pool || !holdsSeats(pool)) {
                return { git_id: userId, isValid: false };
            }
            const seat = await UserLicenseRepository.findOne({
                where: { git_id: userId, ...seatScope(pool) },
            });
            return { git_id: userId, isValid: !!seat };
        }

        const license = await UserLicenseRepository.findOne({
            where: {
                git_id: userId,
                organizationLicense: { organizationId, teamId },
                connectionLicenseId: IsNull(),
            },
        });

        return { git_id: userId, isValid: !!license };
    }

    static async validateLicense(
        organizationId: string,
        teamId: string,
        connectionId?: string,
    ): Promise<{
        valid: boolean;
        subscriptionStatus?: SubscriptionStatus;
        planType?: PlanType;
        trialStart?: Date;
        trialEnd?: Date;
        numberOfLicenses?: number;
        stripeCustomerId?: string;
        byok?: boolean;
        trialReviewCreditsTotal?: number;
        trialReviewCreditsUsed?: number;
        trialReviewCreditsRemaining?: number;
        trialCreditTier?: string;
        trialUnlocks?: TrialUnlock[];
        creditBalanceUsd?: number;
        connectionId?: string;
    }> {
        if (!teamId && !connectionId) {
            return this.validateOrganization(organizationId);
        }

        if (connectionId) {
            const pool = await ConnectionLicenseService.resolve(
                organizationId,
                teamId,
                connectionId,
            );
            if (!pool) return { valid: false };
            if (pool.connection) {
                return ConnectionLicenseService.describe(
                    pool.workspace,
                    pool.connection,
                );
            }
        }

        return this.validateWorkspace(organizationId, teamId);
    }

    /** The plan on a workspace's own row (its primary connection's). */
    private static async validateWorkspace(
        organizationId: string,
        teamId: string,
    ): ReturnType<typeof OrganizationLicenseService.validateLicense> {
        const license = await OrganizationLicenseRepository.findOne({
            where: { organizationId, teamId },
        });

        if (!license) return { valid: false };

        // Prepaid-credit balance ("Kodus as the provider") rides on every
        // found-license shape: the API's pre-review gate reads it from here.
        const creditBalanceUsd = Number(license.creditBalanceUsd ?? 0);

        // Plano gratuito é sempre válido
        if (license.planType === PlanType.FREE_BYOK) {
            return {
                valid: true,
                planType: license.planType,
                subscriptionStatus: license.subscriptionStatus,
                numberOfLicenses: license.totalLicenses,
                stripeCustomerId: license?.stripeCustomerId,
                byok: isByokPlan(license.planType),
                creditBalanceUsd,
            };
        }

        // Se estiver em trial, verificar se expirou
        if (license.subscriptionStatus === SubscriptionStatus.TRIAL) {
            const now = new Date();
            if (license.trialEnd && now > license.trialEnd) {
                const migratedLicense = await this.migrateToFreePlan(
                    license.organizationId,
                    license.teamId,
                );
                return {
                    valid: true,
                    subscriptionStatus: migratedLicense.subscriptionStatus,
                    planType: migratedLicense.planType,
                    numberOfLicenses: migratedLicense.totalLicenses,
                    stripeCustomerId: migratedLicense?.stripeCustomerId,
                    byok: isByokPlan(migratedLicense.planType),
                    creditBalanceUsd,
                };
            }

            if (normalizeTrialCredits(license)) {
                await OrganizationLicenseRepository.save(license);
            }

            // Se está em trial e não expirou, retorna com a data
            return {
                valid: true,
                subscriptionStatus: SubscriptionStatus.TRIAL,
                planType: license.planType,
                trialStart: license.createdAt,
                trialEnd: license.trialEnd,
                stripeCustomerId: license?.stripeCustomerId,
                ...buildTrialCreditPayload(license),
                creditBalanceUsd,
            };
        }

        // Para outros status, retorna apenas o status e validade
        return {
            valid: [
                SubscriptionStatus.TRIAL,
                SubscriptionStatus.ACTIVE,
            ].includes(license.subscriptionStatus),
            subscriptionStatus: license.subscriptionStatus,
            planType: license.planType,
            numberOfLicenses: license.totalLicenses,
            stripeCustomerId: license?.stripeCustomerId,
            byok: isByokPlan(license.planType),
            creditBalanceUsd,
        };
    }

    /**
     * An organization-wide read (no team): the best valid plan among the
     * organization's workspaces and their Git connections. Organization-level
     * gates use it, so a plan bought for one connection counts.
     */
    private static async validateOrganization(
        organizationId: string,
    ): ReturnType<typeof OrganizationLicenseService.validateLicense> {
        const workspaces = await OrganizationLicenseRepository.find({
            where: { organizationId },
            order: { createdAt: "ASC" },
        });
        if (!workspaces.length) return { valid: false };

        const connections = await ConnectionLicenseRepository.find({
            where: { organizationId },
        });
        if (workspaces.length === 1 && !connections.length) {
            return this.validateWorkspace(organizationId, workspaces[0].teamId);
        }

        const byId = new Map(workspaces.map((w) => [w.id, w]));
        const candidates = [
            ...(await Promise.all(
                workspaces.map((w) =>
                    this.validateWorkspace(organizationId, w.teamId),
                ),
            )),
            ...connections
                .filter((c) => byId.has(c.organizationLicenseId))
                .map((c) =>
                    ConnectionLicenseService.describe(
                        byId.get(c.organizationLicenseId)!,
                        c,
                    ),
                ),
        ];

        return candidates.reduce((best, candidate) =>
            planRank(candidate) > planRank(best) ? candidate : best,
        );
    }

    static async recalculateTrialUnlocks(
        organizationId: string,
        teamId: string,
        signals: TrialUnlockSignals = {},
    ): Promise<{
        valid: boolean;
        subscriptionStatus?: SubscriptionStatus;
        planType?: PlanType;
        trialStart?: Date;
        trialEnd?: Date;
        byok?: boolean;
        trialReviewCreditsTotal?: number;
        trialReviewCreditsUsed?: number;
        trialReviewCreditsRemaining?: number;
        trialCreditTier?: string;
        trialUnlocks?: TrialUnlock[];
        appliedUnlocks?: string[];
    }> {
        const result = await AppDataSource.transaction(async (manager) => {
            const repository = manager.getRepository(OrganizationLicense);
            const license = await repository.findOne({
                where: { organizationId, teamId },
                lock: { mode: "pessimistic_write" },
            });

            if (!license) return { valid: false };

            if (license.subscriptionStatus !== SubscriptionStatus.TRIAL) {
                return {
                    valid: true,
                    subscriptionStatus: license.subscriptionStatus,
                    planType: license.planType,
                    byok: isByokPlan(license.planType),
                };
            }

            const now = new Date();
            if (license.trialEnd && now > license.trialEnd) {
                // Expired trial is no longer an active trial. Mirror the intent
                // of validateLicense/consume (which migrate/block expired
                // trials) by reporting invalid so callers don't treat it as
                // active. Migration to free still happens via validateLicense.
                return {
                    valid: false,
                    subscriptionStatus: SubscriptionStatus.TRIAL,
                    planType: license.planType,
                    trialStart: license.createdAt,
                    trialEnd: license.trialEnd,
                    ...buildTrialCreditPayload(license),
                };
            }

            normalizeTrialCredits(license);

            // Legacy trial (NULL credits) keeps unlimited reviews — never
            // assign credits via unlock signals. `null += reward` would coerce
            // to a number (JS) and silently cap an unlimited trial, so preserve
            // the NULL marker and return without touching credits or unlocks.
            if (license.trialReviewCreditsTotal == null) {
                return {
                    valid: true,
                    subscriptionStatus: SubscriptionStatus.TRIAL,
                    planType: license.planType,
                    trialStart: license.createdAt,
                    trialEnd: license.trialEnd,
                    ...buildTrialCreditPayload(license),
                };
            }

            const appliedUnlocks: string[] = [];
            const unlocks = mergeTrialUnlocks(
                license.trialUnlocks,
                license.planType,
            );
            const unlocksByKey = new Map(
                unlocks.map((unlock) => [unlock.key, unlock]),
            );

            const completeUnlock = (key: keyof typeof TRIAL_UNLOCK_REWARDS) => {
                const unlock = unlocksByKey.get(key);

                if (!unlock) return;
                if (
                    unlock.status === TrialUnlockStatus.COMPLETED ||
                    unlock.status === TrialUnlockStatus.CLAIMED
                ) {
                    return;
                }

                const rewardCredits = TRIAL_UNLOCK_REWARDS[key];
                unlock.status = TrialUnlockStatus.COMPLETED;
                unlock.completedAt = now.toISOString();
                unlock.rewardCredits = rewardCredits;
                license.trialReviewCreditsTotal += rewardCredits;
                license.trialReviewCreditsRemaining += rewardCredits;
                appliedUnlocks.push(key);
            };

            if (signals.companyEmailVerified) completeUnlock("company_email");
            if ((signals.workspaceMembersCount ?? 0) >= 3) {
                completeUnlock("team_setup");
            }
            if ((signals.codeHostMembersCount ?? 0) >= 10) {
                completeUnlock("code_org_10_plus");
            }

            const byokUnlock = unlocksByKey.get("byok");
            if (byokUnlock) {
                byokUnlock.status =
                    isByokPlan(license.planType) || signals.byok
                        ? TrialUnlockStatus.COMPLETED
                        : TrialUnlockStatus.AVAILABLE;
            }

            const manualUnlock = unlocksByKey.get("manual_extension");
            if (manualUnlock?.status === TrialUnlockStatus.LOCKED) {
                manualUnlock.status = TrialUnlockStatus.AVAILABLE;
            }

            license.trialUnlocks = unlocks;

            const manualStatus = unlocksByKey.get("manual_extension")?.status;
            const codeOrgStatus = unlocksByKey.get("code_org_10_plus")?.status;
            const isManual =
                manualStatus === TrialUnlockStatus.COMPLETED ||
                manualStatus === TrialUnlockStatus.CLAIMED;
            const isQualified =
                codeOrgStatus === TrialUnlockStatus.COMPLETED ||
                codeOrgStatus === TrialUnlockStatus.CLAIMED;
            const hasTeamSignal = ["company_email", "team_setup"].some(
                (key) => {
                    const status = unlocksByKey.get(key)?.status;
                    return (
                        status === TrialUnlockStatus.COMPLETED ||
                        status === TrialUnlockStatus.CLAIMED
                    );
                },
            );

            license.trialCreditTier = isManual
                ? TrialCreditTier.MANUAL
                : isQualified
                  ? TrialCreditTier.QUALIFIED
                  : hasTeamSignal
                    ? TrialCreditTier.TEAM_SIGNAL
                    : TrialCreditTier.BASE;

            await repository.save(license);

            return {
                valid: true,
                subscriptionStatus: SubscriptionStatus.TRIAL,
                planType: license.planType,
                trialStart: license.createdAt,
                trialEnd: license.trialEnd,
                ...buildTrialCreditPayload(license),
                appliedUnlocks,
            };
        });

        clearCacheByPrefix("org-license");

        return result;
    }

    static async consumeTrialReviewCredit(
        organizationId: string,
        teamId: string,
        usageKey?: string,
    ): Promise<{
        allowed: boolean;
        reason?: string;
        alreadyConsumed?: boolean;
        trialReviewCreditsTotal?: number;
        trialReviewCreditsUsed?: number;
        trialReviewCreditsRemaining?: number;
        trialCreditTier?: string;
        trialUnlocks?: TrialUnlock[];
    }> {
        const result = await AppDataSource.transaction(async (manager) => {
            const repository = manager.getRepository(OrganizationLicense);
            const license = await repository.findOne({
                where: { organizationId, teamId },
                lock: { mode: "pessimistic_write" },
            });

            if (!license) {
                return {
                    allowed: false,
                    reason: "LICENSE_NOT_FOUND",
                };
            }

            if (license.subscriptionStatus !== SubscriptionStatus.TRIAL) {
                return {
                    allowed: true,
                    reason: "NOT_TRIAL",
                };
            }

            // Legacy trials (created before the credit model) have NULL credits
            // and keep unlimited reviews — never gate them. (Defense in depth:
            // the API already skips consume for these, but guard here too so a
            // direct call can't trip the `remaining <= 0` check on a NULL.)
            if (license.trialReviewCreditsTotal == null) {
                return {
                    allowed: true,
                    reason: "LEGACY_TRIAL",
                };
            }

            const now = new Date();
            if (license.trialEnd && now > license.trialEnd) {
                return {
                    allowed: false,
                    reason: "TRIAL_EXPIRED",
                    ...buildTrialCreditPayload(license),
                };
            }

            const normalized = normalizeTrialCredits(license);

            if (
                usageKey &&
                license.trialReviewCreditUsageKeys.includes(usageKey)
            ) {
                if (normalized) {
                    await repository.save(license);
                }

                return {
                    allowed: true,
                    alreadyConsumed: true,
                    ...buildTrialCreditPayload(license),
                };
            }

            if (license.trialReviewCreditsRemaining <= 0) {
                if (normalized) {
                    await repository.save(license);
                }

                return {
                    allowed: false,
                    reason: "TRIAL_REVIEW_CREDITS_EXHAUSTED",
                    ...buildTrialCreditPayload(license),
                };
            }

            license.trialReviewCreditsUsed += 1;
            license.trialReviewCreditsRemaining -= 1;

            if (usageKey) {
                license.trialReviewCreditUsageKeys = [
                    ...license.trialReviewCreditUsageKeys,
                    usageKey,
                ];
            }

            await repository.save(license);

            return {
                allowed: true,
                ...buildTrialCreditPayload(license),
            };
        });

        clearCacheByPrefix("org-license");

        return result;
    }

    static async getAllUsersWithLicense(
        organizationId: string,
        teamId: string,
        connectionId?: string,
    ): Promise<{ git_id: string }[]> {
        const pool = connectionId
            ? await ConnectionLicenseService.resolve(
                  organizationId,
                  teamId,
                  connectionId,
              )
            : null;
        if (connectionId && !pool) return [];

        if (pool?.connection) {
            if (!holdsSeats(pool)) return [];
            const seats = await UserLicenseRepository.find({
                where: {
                    licenseStatus: LicenseStatus.ACTIVE,
                    connectionLicenseId: pool.connection.id,
                },
                order: { createdAt: "DESC" },
            });
            return seats.map((seat) => ({ git_id: seat.git_id }));
        }

        const licenses = await UserLicenseRepository.find({
            where: {
                licenseStatus: LicenseStatus.ACTIVE,
                connectionLicenseId: IsNull(),
                organizationLicense: {
                    organizationId,
                    teamId,
                    subscriptionStatus: In([
                        SubscriptionStatus.ACTIVE,
                        SubscriptionStatus.TRIAL,
                    ]),
                },
            },
            relations: ["organizationLicense"],
            order: {
                createdAt: "DESC",
            },
        });

        return licenses.map((license) => ({
            git_id: license.git_id,
        }));
    }

    /**
     * Returns active trials whose trialEnd falls inside the 24-hour
     * window starting at `daysAhead` days from now. Lets the
     * notification cron query "trials expiring in exactly 7 days" or
     * "exactly 1 day" without re-firing for the same trial on
     * consecutive runs.
     *
     * Read-only — does not mutate license state.
     */
    static async findTrialsExpiringInWindow(
        daysAhead: number
    ): Promise<OrganizationLicense[]> {
        const now = Date.now();
        const windowStart = new Date(now + daysAhead * 24 * 60 * 60 * 1000);
        const windowEnd = new Date(windowStart.getTime() + 24 * 60 * 60 * 1000);
        return OrganizationLicenseRepository.find({
            where: {
                subscriptionStatus: SubscriptionStatus.TRIAL,
                trialEnd: Between(windowStart, windowEnd),
            },
        });
    }

    static async updateExpiredTrials(): Promise<number> {
        const now = new Date();
        const expiredTrials = await OrganizationLicenseRepository.find({
            where: {
                subscriptionStatus: SubscriptionStatus.TRIAL,
                trialEnd: LessThan(now),
            },
        });

        for (const trial of expiredTrials) {
            await this.migrateToFreePlan(trial.organizationId, trial.teamId);
        }

        return expiredTrials.length;
    }

    static async migrateExpiredTrialsToFree(): Promise<number> {
        const now = new Date();
        const expiredTrials = await OrganizationLicenseRepository.find({
            where: {
                subscriptionStatus: SubscriptionStatus.TRIAL,
                trialEnd: LessThan(now),
            },
        });

        let migratedCount = 0;

        for (const trial of expiredTrials) {
            try {
                await this.migrateToFreePlan(
                    trial.organizationId,
                    trial.teamId,
                );
                migratedCount++;
                console.log(
                    `Trial migrado para plano gratuito: orgId=${trial.organizationId}, teamId=${trial.teamId}`,
                );
            } catch (error) {
                console.error(
                    `Erro ao migrar trial para plano gratuito: orgId=${trial.organizationId}, teamId=${trial.teamId}`,
                    error,
                );
            }
        }

        return migratedCount;
    }

    static async updateTrial(orgId: string, teamId: string, newTrialEnd: Date) {
        const license = await OrganizationLicenseRepository.findOne({
            where: { organizationId: orgId, teamId },
        });

        if (!license) {
            throw new Error("Licença não encontrada");
        }

        license.trialEnd = newTrialEnd;
        await OrganizationLicenseRepository.save(license);

        // Limpar cache para garantir que as consultas futuras obtenham dados atualizados
        clearCacheByPrefix("org-license");
        clearCacheByPrefix("user-license");
        clearCacheByPrefix("users-license");

        return license;
    }

    static async migrateToFreePlan(
        organizationId: string,
        teamId: string,
    ): Promise<OrganizationLicense> {
        const license = await OrganizationLicenseRepository.findOne({
            where: { organizationId, teamId },
        });

        if (!license) {
            throw new Error("Licença não encontrada");
        }

        // Migrar para plano gratuito
        // The Stripe customer stays: the prepaid wallet's purchases and the
        // saved auto top-up card are on it.
        license.planType = PlanType.FREE_BYOK;
        license.subscriptionStatus = SubscriptionStatus.ACTIVE;
        license.stripeSubscriptionId = null;

        await OrganizationLicenseRepository.save(license);

        // Limpar cache para garantir que as consultas futuras obtenham dados atualizados
        clearCacheByPrefix("org-license");
        clearCacheByPrefix("user-license");
        clearCacheByPrefix("users-license");

        KodusNotificationClient.notifyPlanChanged({
            organizationId: license.organizationId,
            teamId: license.teamId,
            planType: license.planType,
            subscriptionStatus: license.subscriptionStatus,
        }).catch(() => {
            /* defense-in-depth — client swallows internally */
        });

        return license;
    }
}
