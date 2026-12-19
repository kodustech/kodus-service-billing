import { Request, Response } from "express";

import { BillingNotClosedError } from "../services/OrganizationDeletionService";
import { organizationDeletion } from "../services/organizationDeletion";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuidOf = (value: unknown): string | null =>
  typeof value === "string" && UUID.test(value) ? value : null;

type Action = "freeze" | "close" | "purge";

/**
 * The deletion runner's calls (kodus-ai, signed). Each is idempotent and
 * keyed by the deletion id in the body: a retry after a lost response
 * repeats nothing.
 */
export class OrganizationDeletionController {
  static async preview(req: Request, res: Response): Promise<Response> {
    const organizationId = uuidOf(req.params.organizationId);
    if (!organizationId) {
      return res.status(400).json({ error: "organizationId inválido" });
    }
    try {
      return res.json(await organizationDeletion.preview(organizationId));
    } catch (error) {
      return OrganizationDeletionController.failed(
        res,
        "preview",
        organizationId,
        error,
      );
    }
  }

  static freeze(req: Request, res: Response): Promise<Response> {
    return OrganizationDeletionController.run("freeze", req, res);
  }

  static close(req: Request, res: Response): Promise<Response> {
    return OrganizationDeletionController.run("close", req, res);
  }

  static purge(req: Request, res: Response): Promise<Response> {
    return OrganizationDeletionController.run("purge", req, res);
  }

  private static async run(
    action: Action,
    req: Request,
    res: Response,
  ): Promise<Response> {
    const organizationId = uuidOf(req.params.organizationId);
    const deletionId = uuidOf(req.body?.deletionId);
    if (!organizationId || !deletionId) {
      return res
        .status(400)
        .json({ error: "organizationId e deletionId são obrigatórios (uuid)" });
    }
    try {
      return res.json(
        await organizationDeletion[action](organizationId, deletionId),
      );
    } catch (error) {
      if (error instanceof BillingNotClosedError) {
        return res.status(409).json({ error: error.message });
      }
      return OrganizationDeletionController.failed(
        res,
        action,
        organizationId,
        error,
        deletionId,
      );
    }
  }

  private static failed(
    res: Response,
    action: string,
    organizationId: string,
    error: unknown,
    deletionId?: string,
  ): Response {
    console.error(
      JSON.stringify({
        message: "organization_deletion_call_failed",
        action,
        organizationId,
        deletionId,
        error:
          error instanceof Error
            ? { name: error.name, message: error.message }
            : { message: String(error) },
      }),
    );
    return res.status(500).json({ error: "ORGANIZATION_DELETION_FAILED" });
  }
}
