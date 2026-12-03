import { Request, Response } from "express";
import { OrganizationLicenseService } from "../services/OrganizationLicenseService";
import { CheckoutRetryError, StripeService } from "../services/StripeService";
import { PlanType } from "../entities/OrganizationLicense";
import Stripe from "stripe";
import validateAdminToken from "../config/utils/adminToken";
import { PlanCatalogService } from "../services/PlanCatalogService";
import { AutoTopUpService, PendingAutoTopUpError } from "../services/AutoTopUpService";
import { CreditService } from "../services/CreditService";
import { ConnectionLicenseService } from "../services/ConnectionLicenseService";
import { OrganizationDeletingError } from "../services/OrganizationDeletionService";

/** A connection id from a query or body; anything but a non-empty string is absent. */
const connectionIdOf = (value: unknown): string | undefined =>
    typeof value === "string" && value.trim() ? value.trim() : undefined;

/** Name and message only: a raw error can carry request details. */
const errorSummary = (error: unknown) =>
    error instanceof Error
        ? { name: error.name, message: error.message }
        : { message: String(error) };

/** The organization is being deleted: nothing new is bought or debited. */
const deleting = (res: Response) =>
    res.status(409).json({ error: "ORGANIZATION_DELETING" });

export class SubscriptionController {
    static async createTrial(req: Request, res: Response): Promise<Response> {
        try {
            const { organizationId, teamId, byok } = req.body;

            if (!organizationId || !teamId) {
                return res.status(400).json({
                    error: "ID da organização e teamId são obrigatórios",
                });
            }

            const planType = Boolean(byok)
                ? PlanType.TEAMS_BYOK
                : PlanType.TEAMS_MANAGED;

            const license = await OrganizationLicenseService.createTrialLicense(
                organizationId,
                teamId,
                planType,
            );

            return res.status(201).json(license);
        } catch (error) {
            console.error("Erro ao criar trial:", error);

            // Se for erro de licença duplicada, retorna 409 Conflict
            if (
                error instanceof Error &&
                error.message ===
                    "Já existe uma licença para esta organização e time"
            ) {
                return res.status(409).json({
                    error: error.message,
                });
            }

            return res
                .status(500)
                .json({ error: "Erro ao criar licença trial" });
        }
    }

    static async createCheckoutSession(
        req: Request,
        res: Response,
    ): Promise<Response> {
        try {
            const { organizationId, quantity, teamId, planType, connectionId } =
                req.body;

            if (!organizationId || !quantity || !teamId) {
                return res.status(400).json({
                    error: "ID da organização, quantidade e teamId são obrigatórios",
                });
            }

            const checkoutUrl = await StripeService.createCheckoutSession(
                organizationId,
                quantity,
                teamId,
                planType || PlanType.TEAMS_MANAGED_LEGACY,
                connectionIdOf(connectionId),
            );
            if (checkoutUrl === null) {
                return res.status(404).json({ error: "LICENSE_NOT_FOUND" });
            }

            return res.json({ url: checkoutUrl });
        } catch (error) {
            if (error instanceof OrganizationDeletingError) return deleting(res);
            if (error instanceof CheckoutRetryError) {
                return res
                    .status(409)
                    .json({ error: "CHECKOUT_RETRY", message: error.message });
            }
            console.error("Erro ao criar sessão de checkout:", error);
            return res
                .status(500)
                .json({ error: "Erro ao criar sessão de checkout" });
        }
    }

    static async handleWebhook(req: Request, res: Response): Promise<Response> {
        const sig = req.headers["stripe-signature"] as string;

        if (!sig) {
            return res.status(400).json({ error: "Stripe signature missing" });
        }

        try {
            const stripe = new Stripe(process.env.STRIPE_SECRET_KEY || "");

            const event = stripe.webhooks.constructEvent(
                req.body,
                sig,
                process.env.STRIPE_WEBHOOK_SECRET || "",
            );

            console.log("Webhook event processado com sucesso:", event.type);

            await StripeService.handleWebhookEvent(event);

            return res.json({ received: true });
        } catch (error) {
            console.error("Webhook error:", error);
            return res.status(400).json({ error: "Webhook error" });
        }
    }

    static async getPlans(req: Request, res: Response): Promise<Response> {
        try {
            const catalog = await PlanCatalogService.getCatalog();

            return res.json(catalog);
        } catch (error) {
            console.error("Erro ao listar planos:", error);
            return res.status(500).json({ error: "Erro ao listar planos" });
        }
    }

    static getTrialTerms(req: Request, res: Response): Response {
        return res.json(OrganizationLicenseService.getTrialTerms());
    }

    static async validateLicense(
        req: Request,
        res: Response,
    ): Promise<Response> {
        try {
            const { organizationId, teamId, connectionId } = req.query;

            if (!organizationId) {
                return res.status(400).json({
                    error: "ID da organização e cloudToken são obrigatórios",
                });
            }

            const result = await OrganizationLicenseService.validateLicense(
                organizationId as string,
                teamId as string,
                connectionIdOf(connectionId),
            );

            return res.json(result);
        } catch (error) {
            console.error("Erro ao validar token:", error);
            return res.status(500).json({ error: "Erro ao validar token" });
        }
    }

    static async consumeTrialReviewCredit(
        req: Request,
        res: Response,
    ): Promise<Response> {
        try {
            const { organizationId, teamId, usageKey } = req.body;

            if (!organizationId || !teamId) {
                return res.status(400).json({
                    error: "ID da organização e teamId são obrigatórios",
                });
            }

            const result =
                await OrganizationLicenseService.consumeTrialReviewCredit(
                    organizationId,
                    teamId,
                    usageKey,
                );

            if (!result.allowed) {
                return res.status(402).json(result);
            }

            return res.status(200).json(result);
        } catch (error) {
            console.error("Erro ao consumir crédito de trial:", error);
            return res.status(500).json({
                error: "Erro ao consumir crédito de trial",
            });
        }
    }

    static async recalculateTrialUnlocks(
        req: Request,
        res: Response,
    ): Promise<Response> {
        try {
            const { organizationId, teamId, signals } = req.body;

            if (!organizationId || !teamId) {
                return res.status(400).json({
                    error: "ID da organização e teamId são obrigatórios",
                });
            }

            const result =
                await OrganizationLicenseService.recalculateTrialUnlocks(
                    organizationId,
                    teamId,
                    signals ?? {},
                );

            return res.status(200).json(result);
        } catch (error) {
            console.error("Erro ao recalcular unlocks de trial:", error);
            return res.status(500).json({
                error: "Erro ao recalcular unlocks de trial",
            });
        }
    }

    static async assignLicense(req: Request, res: Response): Promise<Response> {
        try {
            const {
                organizationId,
                users,
                teamId,
                editedBy,
                userName,
                connectionId,
            } = req.body;

            if (!organizationId || !teamId) {
                return res.status(400).json({
                    error: "ID da organização e teamId são obrigatórios",
                });
            }

            // Normaliza o input para sempre ser um array
            const usersArray = Array.isArray(users) ? users : [users];

            if (!usersArray.length) {
                return res.status(400).json({
                    error: "É necessário fornecer pelo menos um usuário",
                });
            }

            // Validar estrutura de cada usuário
            for (const user of usersArray) {
                if (
                    !user.gitId ||
                    !user.gitTool ||
                    user.licenseStatus === undefined
                ) {
                    return res.status(400).json({
                        error: "Cada usuário deve ter gitId, gitTool e licenseStatus",
                    });
                }
            }

            const results =
                await OrganizationLicenseService.assignLicensesToUsers(
                    organizationId,
                    teamId,
                    usersArray,
                    connectionIdOf(connectionId),
                );

            if (results.successful.length > 0) {
                OrganizationLicenseService.notifyUserStatusChanges(
                    results.successful,
                    organizationId,
                    teamId,
                    editedBy,
                    userName,
                ).catch((error) => {
                    console.error(
                        "Erro ao tentar registrar log de status:",
                        error,
                    );
                });
            }

            return res.status(201).json(results);
        } catch (error) {
            console.error("Erro ao atribuir licença(s):", error);
            return res.status(500).json({
                error:
                    error instanceof Error
                        ? error.message
                        : "Erro ao atribuir licença(s) ao(s) usuário(s)",
            });
        }
    }

    static async checkUserLicense(
        req: Request,
        res: Response,
    ): Promise<Response> {
        try {
            const { organizationId, gitId, teamId, connectionId } = req.query;

            if (!organizationId || !gitId || !teamId) {
                return res.status(400).json({
                    error: "ID da organização, userId e teamId são obrigatórios",
                });
            }

            const license = await OrganizationLicenseService.checkUserLicense(
                organizationId as string,
                gitId as string,
                teamId as string,
                connectionIdOf(connectionId),
            );

            return res.status(200).json(license);
        } catch (error) {
            console.error("Erro ao verificar licença do usuário:", error);
            return res
                .status(500)
                .json({ error: "Erro ao verificar licença do usuário" });
        }
    }

    static async getAllUsersWithLicense(
        req: Request,
        res: Response,
    ): Promise<Response> {
        try {
            const { organizationId, teamId, connectionId } = req.query;

            if (!organizationId || !teamId) {
                return res.status(400).json({
                    error: "ID da organização e teamId são obrigatórios",
                });
            }

            const licenses =
                await OrganizationLicenseService.getAllUsersWithLicense(
                    organizationId as string,
                    teamId as string,
                    connectionIdOf(connectionId),
                );

            return res.status(200).json(licenses);
        } catch (error) {
            console.error("Erro ao buscar usuários com licença:", error);
            return res.status(500).json({
                error: "Erro ao buscar usuários com licença",
            });
        }
    }

    // ── Git connections of a workspace ─────────────────────────────────

    static async bindPrimaryConnection(
        req: Request,
        res: Response,
    ): Promise<Response> {
        try {
            const { organizationId, teamId } = req.body ?? {};
            const connectionId = connectionIdOf(req.body?.connectionId);
            if (!organizationId || !teamId || !connectionId) {
                return res.status(400).json({
                    error: "organizationId, teamId and connectionId are required",
                });
            }

            const result = await ConnectionLicenseService.bindPrimary(
                organizationId,
                teamId,
                connectionId,
            );
            if (!result.found) {
                return res.status(404).json({ error: "LICENSE_NOT_FOUND" });
            }
            return res.json(result);
        } catch (error) {
            console.error("Error binding the primary connection:", errorSummary(error));
            return res
                .status(500)
                .json({ error: "Error binding the primary connection" });
        }
    }

    static async releaseConnection(
        req: Request,
        res: Response,
    ): Promise<Response> {
        try {
            const { organizationId, teamId } = req.body ?? {};
            const connectionId = connectionIdOf(req.body?.connectionId);
            if (!organizationId || !teamId || !connectionId) {
                return res.status(400).json({
                    error: "organizationId, teamId and connectionId are required",
                });
            }

            return res.json(
                await ConnectionLicenseService.release(
                    organizationId,
                    teamId,
                    connectionId,
                ),
            );
        } catch (error) {
            console.error("Error releasing the connection:", errorSummary(error));
            return res
                .status(500)
                .json({ error: "Error releasing the connection" });
        }
    }

    static async listConnectionLicenses(
        req: Request,
        res: Response,
    ): Promise<Response> {
        try {
            const { organizationId, teamId } = req.query;
            if (!organizationId || !teamId) {
                return res.status(400).json({
                    error: "organizationId and teamId are required",
                });
            }

            const pool = await ConnectionLicenseService.resolve(
                organizationId as string,
                teamId as string,
            );
            if (!pool) {
                return res.json({ primaryConnectionId: null, connections: [] });
            }

            const connections = await ConnectionLicenseService.listForWorkspace(
                pool.workspace,
            );
            const primaryConnectionId = pool.workspace.primaryConnectionId ?? null;
            return res.json({
                primaryConnectionId,
                connections: await Promise.all(
                    connections.map(async (connection) => {
                        const ownSubscription =
                            ConnectionLicenseService.hasOwnSubscription(connection);
                        // While no primary is bound, a connection without a
                        // subscription of its own bills on the workspace:
                        // described as seat checks read it.
                        const plan =
                            !ownSubscription && !primaryConnectionId
                                ? {
                                      ...(await OrganizationLicenseService.validateLicense(
                                          organizationId as string,
                                          teamId as string,
                                          connection.connectionId,
                                      )),
                                      connectionId: connection.connectionId,
                                  }
                                : ConnectionLicenseService.describe(
                                      pool.workspace,
                                      connection,
                                  );
                        return { ...plan, ownSubscription };
                    }),
                ),
            });
        } catch (error) {
            console.error("Error listing connection licences:", errorSummary(error));
            return res
                .status(500)
                .json({ error: "Error listing connection licences" });
        }
    }

    static async getCustomerPortalUrl(req: Request, res: Response) {
        try {
            const { organizationId, teamId } = req.params;

            if (!organizationId || !teamId) {
                return res.status(400).json({
                    error: "Organization ID and Team ID are required.",
                });
            }

            const url = await StripeService.createCustomerPortalSession(
                organizationId as string,
                teamId as string,
            );

            return res.json({ url });
        } catch (error) {
            return res.status(400).json({
                error:
                    error instanceof Error
                        ? error.message
                        : "Erro ao gerar URL do portal",
            });
        }
    }

    static async updateTrial(req: Request, res: Response): Promise<Response> {
        try {
            const { organizationId, teamId, trialEnd, adminToken } = req.body;

            if (!organizationId || !teamId || !trialEnd || !adminToken) {
                return res.status(400).json({
                    error: "ID da organização, teamId, trialEnd e token de admin são obrigatórios",
                });
            }

            const isValidAdmin = validateAdminToken(adminToken);

            if (!isValidAdmin) {
                return res.status(401).json({
                    error: "Token de admin inválido",
                });
            }

            const dateRegex =
                /^\d{4}-\d{2}-\d{2}(T\d{2}(:\d{2}){0,1})?\.\d{3}Z$/;
            if (
                !dateRegex.test(trialEnd) &&
                !/^\d{4}-\d{2}-\d{2}$/.test(trialEnd)
            ) {
                return res.status(400).json({
                    error: "A data de fim do trial deve estar no formato ISO 8601 (YYYY-MM-DDTHH:MM:SS.SSSZ) ou YYYY-MM-DD",
                });
            }

            const updatedLicense = await OrganizationLicenseService.updateTrial(
                organizationId,
                teamId,
                new Date(trialEnd),
            );

            return res.status(200).json(updatedLicense);
        } catch (error) {
            console.error("Erro ao atualizar trial:", error);
            return res.status(500).json({
                error: "Erro ao atualizar trial",
            });
        }
    }

    static async migrateToFreePlan(
        req: Request,
        res: Response,
    ): Promise<Response> {
        try {
            const { organizationId, teamId } = req.body;

            if (!organizationId || !teamId) {
                return res.status(400).json({
                    error: "ID da organização e teamId são obrigatórios",
                });
            }

            const license = await OrganizationLicenseService.migrateToFreePlan(
                organizationId,
                teamId,
            );

            return res.json({ success: true, license });
        } catch (error) {
            console.error("Erro ao migrar para plano gratuito:", error);
            return res.status(500).json({
                error:
                    error instanceof Error
                        ? error.message
                        : "Erro ao migrar para plano gratuito",
            });
        }
    }

    // ── Prepaid credits ("Kodus as the provider") ──────────────────────

    static async getCreditBalance(
        req: Request,
        res: Response,
    ): Promise<Response> {
        try {
            const { organizationId, teamId } = req.query;

            if (!organizationId) {
                return res.status(400).json({
                    error: "ID da organização é obrigatório",
                });
            }

            const balance = await CreditService.getBalance(
                organizationId as string,
                (teamId as string) || undefined,
            );

            if (!balance) {
                return res.status(404).json({ error: "Licença não encontrada" });
            }

            return res.json(balance);
        } catch (error) {
            console.error("Erro ao consultar saldo de créditos:", error);
            return res
                .status(500)
                .json({ error: "Erro ao consultar saldo de créditos" });
        }
    }

    static async listCreditLedger(
        req: Request,
        res: Response,
    ): Promise<Response> {
        try {
            const { organizationId, limit, before, beforeId, types } = req.query;

            if (!organizationId) {
                return res.status(400).json({
                    error: "ID da organização é obrigatório",
                });
            }

            const beforeDate = before ? new Date(String(before)) : undefined;
            if (beforeDate && Number.isNaN(beforeDate.getTime())) {
                return res.status(400).json({ error: "before inválido" });
            }

            const entries = await CreditService.listLedger(
                organizationId as string,
                {
                    limit: limit ? Number(limit) : undefined,
                    before: beforeDate,
                    beforeId: beforeId ? String(beforeId) : undefined,
                    types: types ? String(types).split(",") : undefined,
                },
            );

            return res.json({ entries });
        } catch (error) {
            console.error("Erro ao listar ledger de créditos:", error);
            return res
                .status(500)
                .json({ error: "Erro ao listar ledger de créditos" });
        }
    }

    static async updateAutoTopUp(
        req: Request,
        res: Response,
    ): Promise<Response> {
        try {
            const { organizationId, teamId, enabled, thresholdUsd, amountUsd, monthlyLimitUsd } =
                req.body ?? {};
            if (!organizationId) {
                return res.status(400).json({
                    error: "ID da organização é obrigatório",
                });
            }
            const result = await AutoTopUpService.updateSettings(
                String(organizationId),
                teamId ? String(teamId) : undefined,
                {
                    enabled: enabled === true,
                    monthlyLimitUsd,
                    // JSON null means "leave it": Number(null) would be 0.
                    thresholdUsd:
                        thresholdUsd === undefined || thresholdUsd === null
                            ? undefined
                            : Number(thresholdUsd),
                    amountUsd:
                        amountUsd === undefined || amountUsd === null
                            ? undefined
                            : Number(amountUsd),
                },
            );
            if (result.ok === true) {
                return res.json(result.state);
            }
            const code = (result as { code: string }).code;
            const status =
                code === "LICENSE_NOT_FOUND"
                    ? 404
                    : code === "NO_PAYMENT_METHOD" ||
                        code === "ORGANIZATION_DELETING"
                      ? 409
                      : 400;
            return res.status(status).json({ error: code });
        } catch (error) {
            if (error instanceof PendingAutoTopUpError) {
                return res.status(409).json({ error: error.message, code: error.code });
            }
            console.error("Erro ao configurar auto top-up:", error);
            return res
                .status(500)
                .json({ error: "Erro ao configurar auto top-up" });
        }
    }

    static async createCreditPaymentMethodCheckout(
        req: Request,
        res: Response,
    ): Promise<Response> {
        try {
            const { organizationId, teamId } = req.body ?? {};
            if (!organizationId || !teamId) {
                return res.status(400).json({
                    error: "ID da organização e teamId são obrigatórios",
                });
            }
            const url = await StripeService.createCreditSetupSession(
                String(organizationId),
                String(teamId),
            );
            return res.json({ url });
        } catch (error) {
            if (error instanceof OrganizationDeletingError) return deleting(res);
            console.error("Erro ao criar sessão de cartão:", error);
            return res
                .status(500)
                .json({ error: "Erro ao criar sessão de cartão" });
        }
    }

    static async removeCreditPaymentMethod(
        req: Request,
        res: Response,
    ): Promise<Response> {
        try {
            const { organizationId, teamId } = req.query;
            if (!organizationId) {
                return res.status(400).json({
                    error: "ID da organização é obrigatório",
                });
            }
            const state = await AutoTopUpService.detachPaymentMethod(
                String(organizationId),
                teamId ? String(teamId) : undefined,
            );
            if (!state) {
                return res.status(404).json({ error: "Licença não encontrada" });
            }
            return res.json(state);
        } catch (error) {
            if (error instanceof PendingAutoTopUpError) {
                return res.status(409).json({ error: error.message, code: error.code });
            }
            console.error("Erro ao remover cartão:", error);
            return res.status(500).json({ error: "Erro ao remover cartão" });
        }
    }

    static async createCreditCheckout(
        req: Request,
        res: Response,
    ): Promise<Response> {
        try {
            const { organizationId, teamId, creditUsd } = req.body;

            if (!organizationId || !teamId) {
                return res.status(400).json({
                    error: "ID da organização e teamId são obrigatórios",
                });
            }

            const amount = CreditService.validatePurchaseAmount(creditUsd);
            if (amount === null) {
                return res.status(400).json({
                    error: "creditUsd inválido: use um pacote listado ou um valor inteiro em dólares dentro dos limites",
                });
            }

            const url = await StripeService.createCreditCheckoutSession(
                organizationId,
                teamId,
                amount,
            );

            return res.json({ url, ...CreditService.quote(amount) });
        } catch (error) {
            if (error instanceof OrganizationDeletingError) return deleting(res);
            const code = (error as { code?: string } | null)?.code;
            if (code === "CREDITS_PRICE_NOT_CONFIGURED") {
                console.error(
                    "Checkout de créditos indisponível:",
                    (error as Error).message,
                );
                return res.status(503).json({
                    error: "Compra de créditos indisponível: preço não configurado",
                });
            }
            if (code === "CREDIT_CURRENCY_NOT_SUPPORTED") {
                console.error(
                    "Moeda do cliente sem preço de créditos:",
                    (error as Error).message,
                    (error as { priceId?: string }).priceId,
                );
                return res.status(409).json({
                    error: (error as Error).message,
                });
            }
            console.error("Erro ao criar checkout de créditos:", error);
            return res
                .status(500)
                .json({ error: "Erro ao criar checkout de créditos" });
        }
    }

    /** Admin-only (adminToken in the body, like /update-trial). */
    static async adjustCredits(
        req: Request,
        res: Response,
    ): Promise<Response> {
        try {
            const { organizationId, teamId, amountUsd, usageKey, reason, adminToken } =
                req.body;

            if (!validateAdminToken(adminToken)) {
                return res.status(403).json({ error: "adminToken inválido" });
            }
            if (!organizationId || !usageKey || !reason) {
                return res.status(400).json({
                    error: "organizationId, usageKey e reason são obrigatórios",
                });
            }
            const amount = Number(amountUsd);
            if (!Number.isFinite(amount) || amount === 0) {
                return res.status(400).json({
                    error: "amountUsd deve ser um número diferente de zero",
                });
            }

            const result = await CreditService.adjust({
                organizationId,
                teamId: teamId || undefined,
                amountUsd: amount,
                usageKey,
                reason,
                actor: "admin",
            });

            return res.json(result);
        } catch (error) {
            if ((error as Error)?.message === "LICENSE_NOT_FOUND") {
                return res.status(404).json({ error: "Licença não encontrada" });
            }
            console.error("Erro ao ajustar créditos:", error);
            return res.status(500).json({ error: "Erro ao ajustar créditos" });
        }
    }

    static async debitCredits(req: Request, res: Response): Promise<Response> {
        try {
            const { organizationId, teamId, entries } = req.body;

            if (!organizationId) {
                return res.status(400).json({
                    error: "ID da organização é obrigatório",
                });
            }
            if (!Array.isArray(entries) || entries.length === 0) {
                return res.status(400).json({
                    error: "entries deve ser uma lista não vazia",
                });
            }
            if (entries.length > 500) {
                return res.status(400).json({
                    error: "entries: máximo de 500 itens por chamada",
                });
            }

            if (!teamId) {
                // Without a team the debit lands on whichever workspace of
                // the organization is found first.
                console.warn(
                    JSON.stringify({
                        message: "credits_debit_without_team",
                        organizationId,
                        entries: entries.length,
                    }),
                );
            }

            const result = await CreditService.debit({
                organizationId,
                teamId: teamId || undefined,
                entries,
            });

            return res.json(result);
        } catch (error) {
            if (error instanceof OrganizationDeletingError) return deleting(res);
            if ((error as Error)?.message === "LICENSE_NOT_FOUND") {
                return res.status(404).json({ error: "Licença não encontrada" });
            }
            console.error("Erro ao debitar créditos:", error);
            return res.status(500).json({ error: "Erro ao debitar créditos" });
        }
    }
}
