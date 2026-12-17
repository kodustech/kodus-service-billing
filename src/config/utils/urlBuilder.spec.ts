import { buildKodusApiUrl } from "./urlBuilder";

const VARS = [
  "KODUS_API_URL",
  "API_BILLING_HOSTNAME_API_ORCHESTRATOR",
  "API_BILLING_PORT_API_ORCHESTRATOR",
  "GLOBAL_API_CONTAINER_NAME",
  "NODE_ENV",
];

describe("buildKodusApiUrl", () => {
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const v of VARS) {
      saved[v] = process.env[v];
      delete process.env[v];
    }
    process.env.NODE_ENV = "production";
  });
  afterEach(() => {
    for (const v of VARS) {
      if (saved[v] === undefined) delete process.env[v];
      else process.env[v] = saved[v];
    }
  });

  it("uses KODUS_API_URL as the base, over the hostname/port pair", () => {
    process.env.KODUS_API_URL = "https://api.kodus.io/";
    process.env.API_BILLING_HOSTNAME_API_ORCHESTRATOR = "localhost";
    process.env.API_BILLING_PORT_API_ORCHESTRATOR = "3001";

    expect(buildKodusApiUrl("/billing/events/plan-changed")).toBe(
      "https://api.kodus.io/billing/events/plan-changed",
    );
  });

  it("works with a hostname and no port (the scheme's default port)", () => {
    process.env.API_BILLING_HOSTNAME_API_ORCHESTRATOR = "api.kodus.io";

    expect(buildKodusApiUrl("/billing/events/plan-changed")).toBe(
      "https://api.kodus.io/billing/events/plan-changed",
    );
  });

  it("takes a hostname that already carries its scheme as the base URL", () => {
    process.env.API_BILLING_HOSTNAME_API_ORCHESTRATOR = "https://qa.api.kodus.io";
    process.env.API_BILLING_PORT_API_ORCHESTRATOR = "443";

    expect(buildKodusApiUrl("/user-log/status-change")).toBe(
      "https://qa.api.kodus.io/user-log/status-change",
    );
  });

  it("keeps the hostname + port pair working", () => {
    process.env.NODE_ENV = "development";
    process.env.API_BILLING_HOSTNAME_API_ORCHESTRATOR = "localhost";
    process.env.API_BILLING_PORT_API_ORCHESTRATOR = "3001";

    expect(buildKodusApiUrl("/billing/events/plan-changed")).toBe(
      "http://localhost:3001/billing/events/plan-changed",
    );
  });

  it("returns null when nothing is configured", () => {
    expect(buildKodusApiUrl("/billing/events/plan-changed")).toBeNull();
  });
});
