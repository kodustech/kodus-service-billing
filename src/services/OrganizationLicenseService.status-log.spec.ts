import "reflect-metadata";

import { createHmac } from "crypto";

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
jest.mock("../config/utils/urlBuilder", () => ({
  buildLogApiUrl: jest.fn((path: string) => `https://api.kodus.io${path}`),
}));
jest.mock("axios", () => {
  const mock = {
    post: jest.fn(),
    isAxiosError: (e: any) => Boolean(e?.isAxiosError),
  };
  return { __esModule: true, default: mock, ...mock };
});

import axios from "axios";

import { OrganizationLicenseService } from "./OrganizationLicenseService";
import { buildLogApiUrl } from "../config/utils/urlBuilder";
import { UserLicense } from "../entities/UserLicense";

const post = axios.post as jest.Mock;
const buildUrl = buildLogApiUrl as jest.Mock;
const SECRET = "test-secret";
const PATH = "/user-log/status-change";

/**
 * The kodus-ai API only accepts /user-log/status-change when it is signed
 * with the shared billing secret, the same scheme as /billing/events:
 * HMAC-SHA256 over `POST\n<path>\n<query>\n<timestamp>\n<raw body>`.
 */
describe("OrganizationLicenseService.notifyUserStatusChanges", () => {
  const license = {
    git_id: "42",
    git_tool: "github",
    licenseStatus: "active",
  } as unknown as UserLicense;

  beforeEach(() => {
    post.mockReset().mockResolvedValue({ status: 201 });
    process.env.KODUS_NOTIFICATION_WEBHOOK_SECRET = SECRET;
  });

  afterAll(() => {
    delete process.env.KODUS_NOTIFICATION_WEBHOOK_SECRET;
  });

  it("signs the request over the exact bytes it sends", async () => {
    await OrganizationLicenseService.notifyUserStatusChanges(
      [license],
      "org-1",
      "team-1",
      { email: "admin@example.com", userId: "u-1" },
      "someone",
    );

    expect(post).toHaveBeenCalledTimes(1);
    const [url, rawBody, config] = post.mock.calls[0];
    expect(url).toBe(`https://api.kodus.io${PATH}`);
    expect(typeof rawBody).toBe("string");
    expect(JSON.parse(rawBody)).toMatchObject({
      organizationId: "org-1",
      gitId: "42",
    });

    const timestamp = config.headers["x-kodus-timestamp"];
    const expected = createHmac("sha256", SECRET)
      .update(["POST", PATH, "", timestamp, rawBody].join("\n"))
      .digest("hex");
    expect(config.headers["x-kodus-signature"]).toBe(expected);
  });

  const notify = (licenses: UserLicense[] = [license]) =>
    OrganizationLicenseService.notifyUserStatusChanges(
      licenses,
      "org-1",
      "team-1",
      { email: "admin@example.com", userId: "u-1" },
      "someone",
    );

  const failures = () =>
    errorLog.mock.calls
      .map(([line]) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter((entry) => entry?.message === "user_status_log_failed");

  let errorLog: jest.SpyInstance;
  beforeEach(() => {
    errorLog = jest.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => errorLog.mockRestore());

  it("logs the missing secret and sends nothing unsigned", async () => {
    delete process.env.KODUS_NOTIFICATION_WEBHOOK_SECRET;

    await expect(notify()).resolves.toBeUndefined();

    expect(post).not.toHaveBeenCalled();
    expect(failures()).toEqual([
      expect.objectContaining({
        organizationId: "org-1",
        teamId: "team-1",
        reason: "KODUS_NOTIFICATION_WEBHOOK_SECRET is not configured",
      }),
    ]);
  });

  it("logs a missing kodus-ai host instead of failing silently", async () => {
    buildUrl.mockImplementationOnce(() => {
      throw new Error("API_BILLING_HOSTNAME_API_ORCHESTRATOR missing");
    });

    await expect(notify()).resolves.toBeUndefined();

    expect(post).not.toHaveBeenCalled();
    expect(failures()).toEqual([
      expect.objectContaining({
        reason: "API_BILLING_HOSTNAME_API_ORCHESTRATOR missing",
      }),
    ]);
  });

  it("logs each failed seat with its status or network code and still sends the rest", async () => {
    const other = { ...license, git_id: "43" } as unknown as UserLicense;
    const third = { ...license, git_id: "44" } as unknown as UserLicense;
    post
      .mockRejectedValueOnce(
        Object.assign(new Error("getaddrinfo ENOTFOUND"), {
          isAxiosError: true,
          code: "ENOTFOUND",
        }),
      )
      .mockRejectedValueOnce(
        Object.assign(new Error("Request failed with status code 401"), {
          isAxiosError: true,
          code: "ERR_BAD_REQUEST",
          response: { status: 401 },
        }),
      )
      .mockResolvedValueOnce({ status: 201 });

    await expect(notify([license, other, third])).resolves.toBeUndefined();

    expect(post).toHaveBeenCalledTimes(3);
    expect(failures()).toEqual([
      expect.objectContaining({ gitId: "42", status: null, code: "ENOTFOUND" }),
      expect.objectContaining({ gitId: "43", status: 401 }),
    ]);
  });
});
