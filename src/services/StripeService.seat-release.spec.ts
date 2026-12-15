import "reflect-metadata";

/**
 * Seats can be lowered in the customer portal. When a subscription update
 * drops the paid quantity below the licence's active seats, the most recently
 * assigned seats are deactivated, only in that licence's pool, and a retried
 * webhook changes nothing more. The released seats reach kodus-ai's user
 * status log, and a failure there never fails the webhook.
 *
 * Stripe and the database are fully mocked.
 */
let mockQuantity = 10;

jest.mock("stripe", () =>
  jest.fn().mockImplementation(() => ({
    subscriptionItems: {
      list: jest.fn(async () => ({ data: [{ quantity: mockQuantity }] })),
    },
  })),
);

const workspaces: Array<Record<string, any>> = [];
const connections: Array<Record<string, any>> = [];
const seats: Array<Record<string, any>> = [];

const matches = (row: Record<string, any>, where: Record<string, any>) =>
  Object.entries(where).every(([key, value]) => {
    if (value && typeof value === "object" && "_type" in value) {
      if (value._type === "isNull") return row[key] === null;
      if (value._type === "in") return value._value.includes(row[key]);
    }
    return row[key] === value;
  });

jest.mock("../repositories/OrganizationLicenseRepository", () => ({
  OrganizationLicenseRepository: {
    findOne: jest.fn(async ({ where }: any) =>
      workspaces.find((r) => matches(r, where)) ?? null,
    ),
    save: jest.fn(async (x: unknown) => x),
  },
}));
jest.mock("../repositories/ConnectionLicenseRepository", () => ({
  ConnectionLicenseRepository: {
    findOne: jest.fn(async ({ where }: any) =>
      connections.find((r) => matches(r, where)) ?? null,
    ),
    save: jest.fn(async (x: unknown) => x),
  },
}));
const mockSeatUpdate = jest.fn(async (where: any, values: any) => {
  const rows = seats.filter((r) => matches(r, where));
  rows.forEach((r) => Object.assign(r, values));
  return { affected: rows.length };
});
jest.mock("../repositories/UserLicenseRepository", () => ({
  UserLicenseRepository: {
    find: jest.fn(async ({ where, order }: any) =>
      seats
        .filter((r) => matches(r, where))
        .sort(
          (a, b) =>
            (order.assignedAt === "DESC" ? -1 : 1) *
            (a.assignedAt.getTime() - b.assignedAt.getTime()),
        ),
    ),
    update: (where: any, values: any) => mockSeatUpdate(where, values),
  },
}));
jest.mock("../config/utils/cache", () => ({ clearCacheByPrefix: jest.fn() }));
// No organization in these tests is being deleted.
jest.mock("./organizationDeletion", () => ({
  organizationDeletion: {
    assertNotFrozen: jest.fn(async () => undefined),
    interceptWebhook: jest.fn(async () => false),
  },
}));
jest.mock("./KodusNotificationClient", () => ({
  KodusNotificationClient: { notifyPlanChanged: jest.fn(async () => undefined) },
}));
jest.mock("./CreditService", () => ({ CreditService: {} }));
jest.mock("./AutoTopUpService", () => ({ AutoTopUpService: {} }));
const mockNotifyStatus = jest.fn();
jest.mock("./OrganizationLicenseService", () => ({
  OrganizationLicenseService: {
    notifyUserStatusChanges: (...args: unknown[]) => mockNotifyStatus(...args),
  },
}));

import { StripeService } from "./StripeService";

const seat = (id: string, day: number, extra: Record<string, any> = {}) => ({
  id,
  git_id: id,
  licenseStatus: "active",
  assignedAt: new Date(2026, 0, day),
  createdAt: new Date(2026, 0, day),
  organizationLicenseId: "lic-1",
  connectionLicenseId: null,
  ...extra,
});

const update = (id: string) =>
  StripeService.handleWebhookEvent({
    type: "customer.subscription.updated",
    data: { object: { id, status: "active" } },
  } as any);

const active = () =>
  seats.filter((s) => s.licenseStatus === "active").map((s) => s.id).sort();

beforeEach(() => {
  jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
  mockNotifyStatus.mockReset().mockResolvedValue(undefined);
  workspaces.length = 0;
  connections.length = 0;
  seats.length = 0;
  workspaces.push({
    id: "lic-1",
    organizationId: "org-1",
    teamId: "team-1",
    stripeSubscriptionId: "sub_ws",
    totalLicenses: 4,
    assignedLicenses: 4,
  });
  connections.push({
    id: "cl-1",
    organizationLicenseId: "lic-1",
    organizationId: "org-1",
    teamId: "team-1",
    connectionId: "conn-1",
    stripeSubscriptionId: "sub_conn",
    totalLicenses: 2,
    assignedLicenses: 2,
  });
  seats.push(
    seat("w1", 1),
    seat("w2", 2),
    seat("w3", 3),
    seat("w4", 4),
    seat("c1", 5, { connectionLicenseId: "cl-1" }),
    seat("c2", 6, { connectionLicenseId: "cl-1" }),
    seat("other", 7, { organizationLicenseId: "lic-2" }),
  );
});

describe("seats released when the paid quantity drops", () => {
  it("deactivates the most recently assigned seats above the new quantity", async () => {
    mockQuantity = 2;

    await update("sub_ws");

    expect(active()).toEqual(["c1", "c2", "other", "w1", "w2"]);
    expect(workspaces[0]).toMatchObject({ totalLicenses: 2, assignedLicenses: 2 });
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("subscription_seats_released"),
    );
  });

  it("changes nothing when the quantity still covers the active seats", async () => {
    mockQuantity = 4;

    await update("sub_ws");

    expect(active()).toHaveLength(7);
    expect(mockSeatUpdate).not.toHaveBeenCalled();
    expect(workspaces[0].assignedLicenses).toBe(4);
  });

  it("releases nothing more when the same event is retried", async () => {
    mockQuantity = 3;

    await update("sub_ws");
    await update("sub_ws");

    expect(active()).toEqual(["c1", "c2", "other", "w1", "w2", "w3"]);
    expect(mockSeatUpdate).toHaveBeenCalledTimes(1);
    expect(workspaces[0].assignedLicenses).toBe(3);
  });

  it("releases only the connection's own seats for a connection subscription", async () => {
    mockQuantity = 1;

    await update("sub_conn");

    expect(active()).toEqual(["c1", "other", "w1", "w2", "w3", "w4"]);
    expect(connections[0]).toMatchObject({ totalLicenses: 1, assignedLicenses: 1 });
  });

  it("ignores inactive seats when counting", async () => {
    seats.find((s) => s.id === "w4")!.licenseStatus = "inactive";
    mockQuantity = 3;

    await update("sub_ws");

    expect(mockSeatUpdate).not.toHaveBeenCalled();
  });

  it("logs each released seat as inactive in kodus-ai's user status log", async () => {
    mockQuantity = 2;

    await update("sub_ws");

    expect(mockNotifyStatus).toHaveBeenCalledTimes(1);
    const [released, organizationId, teamId, editedBy, userName] =
      mockNotifyStatus.mock.calls[0];
    expect(released.map((s: any) => [s.git_id, s.licenseStatus]).sort()).toEqual([
      ["w3", "inactive"],
      ["w4", "inactive"],
    ]);
    expect([organizationId, teamId]).toEqual(["org-1", "team-1"]);
    expect(editedBy).toEqual({ email: "system@kodus.ai", userId: "" });
    expect(userName).toBe("Stripe seat change");
  });

  it("logs nothing when no seat is released", async () => {
    mockQuantity = 4;

    await update("sub_ws");
    expect(mockNotifyStatus).not.toHaveBeenCalled();
  });

  it("still applies the update when the status log rejects", async () => {
    mockNotifyStatus.mockRejectedValue(new Error("log down"));
    mockQuantity = 2;

    await expect(update("sub_ws")).resolves.not.toThrow();
    await new Promise((r) => setImmediate(r));

    expect(active()).toEqual(["c1", "c2", "other", "w1", "w2"]);
    expect(workspaces[0].totalLicenses).toBe(2);
    expect(console.error).toHaveBeenCalled();
  });

  it("still applies the update when the status log throws synchronously", async () => {
    mockNotifyStatus.mockImplementation(() => {
      throw new Error("no secret");
    });
    mockQuantity = 2;

    await expect(update("sub_ws")).resolves.not.toThrow();
    expect(active()).toEqual(["c1", "c2", "other", "w1", "w2"]);
  });
});
