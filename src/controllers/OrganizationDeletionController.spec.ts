import "reflect-metadata";

jest.mock("../services/organizationDeletion", () => ({
  organizationDeletion: {
    preview: jest.fn(async () => ({
      trialEndsAt: null,
      subscriptions: [],
      creditBalanceUsd: 12.5,
    })),
    freeze: jest.fn(async () => ({ frozen: true })),
    close: jest.fn(async () => ({
      done: true,
      subscriptions: [],
      pendingTopUps: 0,
      refundedTopUps: 0,
    })),
    purge: jest.fn(async () => ({ purged: true })),
  },
}));

import { BillingNotClosedError } from "../services/OrganizationDeletionService";
import { organizationDeletion } from "../services/organizationDeletion";
import { OrganizationDeletionController } from "./OrganizationDeletionController";

const ORG = "6f1c2a4e-1b7d-4c39-9a51-0d2b8e7f3c11";
const DEL = "0b9e6c52-73a4-4f1e-8d2c-5a7b1e9f4d36";

const response = () => {
  const res: any = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
};
const request = (body: unknown = { deletionId: DEL }, organizationId = ORG) =>
  ({ params: { organizationId }, body }) as any;

describe("OrganizationDeletionController", () => {
  const errors = jest
    .spyOn(console, "error")
    .mockImplementation(() => undefined);
  afterAll(() => errors.mockRestore());

  it("previews what the deletion cancels", async () => {
    const res = response();
    await OrganizationDeletionController.preview(request(undefined), res);
    expect(organizationDeletion.preview).toHaveBeenCalledWith(ORG);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ creditBalanceUsd: 12.5 }),
    );
  });

  it.each([
    ["freeze", { frozen: true }],
    ["close", expect.objectContaining({ done: true })],
    ["purge", { purged: true }],
  ] as const)(
    "%s runs for the deletion named in the body",
    async (action, body) => {
      const res = response();
      await OrganizationDeletionController[action](request(), res);
      expect(organizationDeletion[action]).toHaveBeenCalledWith(ORG, DEL);
      expect(res.json).toHaveBeenCalledWith(body);
    },
  );

  it.each(["freeze", "close", "purge"] as const)(
    "%s answers 400 without a deletion id, or with an organization id that is not one",
    async (action) => {
      for (const req of [
        request({}),
        request({ deletionId: "not-a-uuid" }),
        request({ deletionId: DEL }, "org-1"),
      ]) {
        const res = response();
        await OrganizationDeletionController[action](req, res);
        expect(res.status).toHaveBeenCalledWith(400);
      }
      expect(organizationDeletion[action]).not.toHaveBeenCalled();
    },
  );

  it("answers 409 to a purge before billing closed", async () => {
    (organizationDeletion.purge as jest.Mock).mockRejectedValueOnce(
      new BillingNotClosedError(),
    );
    const res = response();
    await OrganizationDeletionController.purge(request(), res);
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith({ error: "BILLING_NOT_CLOSED" });
  });

  it("answers 500 when Stripe or the database fails, so the runner retries", async () => {
    (organizationDeletion.close as jest.Mock).mockRejectedValueOnce(
      new Error("stripe 502"),
    );
    const res = response();
    await OrganizationDeletionController.close(request(), res);
    expect(res.status).toHaveBeenCalledWith(500);
  });
});
