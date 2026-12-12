import "reflect-metadata";

jest.mock("../config/database", () => ({ AppDataSource: {} }));
jest.mock("../repositories/OrganizationLicenseRepository", () => ({
  OrganizationLicenseRepository: {},
}));
jest.mock("../repositories/ConnectionLicenseRepository", () => ({
  ConnectionLicenseRepository: {},
}));
jest.mock("../repositories/UserLicenseRepository", () => ({
  UserLicenseRepository: {},
}));
jest.mock("../config/utils/cache", () => ({ clearCacheByPrefix: jest.fn() }));
jest.mock("./KodusNotificationClient", () => ({
  KodusNotificationClient: { notifyUserStatusChanged: jest.fn() },
}));

import { OrganizationLicenseService } from "./OrganizationLicenseService";
import { KodusNotificationClient } from "./KodusNotificationClient";
import { UserLicense } from "../entities/UserLicense";

const notify = KodusNotificationClient.notifyUserStatusChanged as jest.Mock;

/**
 * Seat changes reach kodus-ai's activity log through KodusNotificationClient,
 * the channel every other billing callback uses (kodus-ai#3021).
 */
describe("OrganizationLicenseService.notifyUserStatusChanges", () => {
  beforeEach(() => notify.mockReset().mockResolvedValue(undefined));

  it("sends one user-status-changed callback per seat", async () => {
    const seats = [
      { git_id: "42", git_tool: "github", licenseStatus: "active" },
      { git_id: "43", git_tool: "gitlab", licenseStatus: "inactive" },
    ] as unknown as UserLicense[];

    await OrganizationLicenseService.notifyUserStatusChanges(
      seats,
      "org-1",
      "team-1",
      { email: "admin@example.com", userId: "u-1" },
      "someone",
    );

    expect(notify.mock.calls).toEqual([
      [
        {
          gitId: "42",
          gitTool: "github",
          licenseStatus: "active",
          organizationId: "org-1",
          teamId: "team-1",
          editedBy: { email: "admin@example.com", userId: "u-1" },
          userName: "someone",
        },
      ],
      [expect.objectContaining({ gitId: "43", licenseStatus: "inactive" })],
    ]);
  });
});
