import express from "express";
import type { Server } from "http";
import type { AddressInfo } from "net";

import {
  SIGNATURE_HEADER,
  SIGNATURE_MODE_ENV,
  TIMESTAMP_HEADER,
  UNSIGNED_ROUTES,
  WEBHOOK_SECRET_ENV,
  captureRawBody,
  sign,
  signaturePayload,
} from "../config/utils/serviceToken";

/**
 * Outside /credits this service trusted the organizationId in the request:
 * on 2026-11-30 a scanner read license data for chosen orgs with no
 * credential, and assign-license / migrate-to-free / trial / portal took any
 * org the same way. The guard is one `router.use(requireSignedCaller)` at the
 * top of subscription.routes.ts, so this speaks HTTP to the REAL router and
 * walks every registered route: a route added above the guard, or the guard
 * removed, fails here.
 *
 * Controller and cache are stubbed (they need Postgres, Redis and Stripe).
 */
const mockController = () =>
  new Proxy(
    {},
    {
      get:
        () =>
        async (_req: express.Request, res: express.Response): Promise<void> => {
          res.status(200).json({ stub: true });
        },
    },
  );
jest.mock("../controllers/SubscriptionController", () => ({
  SubscriptionController: mockController(),
}));
jest.mock("../controllers/OrganizationDeletionController", () => ({
  OrganizationDeletionController: mockController(),
}));

jest.mock("../middlewares/cacheMiddleware", () => ({
  cacheMiddleware: () => (_req: unknown, _res: unknown, next: () => void) =>
    next(),
}));

const SECRET = "shared-webhook-secret";

type Route = { method: string; path: string };

/** Every route the router registers, outside /credits (its own guard). */
function nonCreditRoutes(router: express.Router): Route[] {
  const out: Route[] = [];
  for (const layer of (router as unknown as { stack: any[] }).stack) {
    const route = layer?.route;
    if (!route?.path || String(route.path).startsWith("/credits")) continue;
    for (const [method, on] of Object.entries(route.methods ?? {})) {
      if (on) out.push({ method: method.toUpperCase(), path: route.path });
    }
  }
  return out;
}

const isUnsigned = (r: Route) =>
  UNSIGNED_ROUTES.some((u) => u.method === r.method && u.path === r.path);

describe("every billing route requires the caller's signature", () => {
  let server: Server;
  let base: string;
  let routes: Route[];
  let warn: jest.SpyInstance;
  const saved = {
    webhook: process.env[WEBHOOK_SECRET_ENV],
    mode: process.env[SIGNATURE_MODE_ENV],
  };

  beforeAll(async () => {
    process.env[WEBHOOK_SECRET_ENV] = SECRET;
    warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    jest.spyOn(console, "log").mockImplementation(() => undefined);

    const { default: router } = await import("./subscription.routes");
    routes = nonCreditRoutes(router);

    const app = express();
    app.use(express.json({ verify: captureRawBody }));
    app.use("/api/billing", router);
    server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const [env, value] of [
      [WEBHOOK_SECRET_ENV, saved.webhook],
      [SIGNATURE_MODE_ENV, saved.mode],
    ] as const) {
      if (value === undefined) delete process.env[env];
      else process.env[env] = value;
    }
    jest.restoreAllMocks();
  });

  beforeEach(() => warn.mockClear());

  const call = async (route: Route, opts: { signed: boolean }) => {
    const path = route.path.replace(/:[A-Za-z]+/g, "x");
    const query = "organizationId=org-1&teamId=team-1";
    const sendsBody = route.method !== "GET" && route.method !== "DELETE";
    const rawBody = sendsBody
      ? JSON.stringify({ organizationId: "org-1", teamId: "team-1" })
      : "";
    const headers: Record<string, string> = sendsBody
      ? { "Content-Type": "application/json" }
      : {};
    if (opts.signed) {
      const timestamp = String(Date.now());
      headers[TIMESTAMP_HEADER] = timestamp;
      headers[SIGNATURE_HEADER] = sign(
        SECRET,
        signaturePayload(
          route.method,
          `/api/billing${path}`,
          query,
          timestamp,
          rawBody,
        ),
      );
    }
    const res = await fetch(`${base}/api/billing${path}?${query}`, {
      method: route.method,
      headers,
      body: sendsBody ? rawBody : undefined,
    });
    return { route: `${route.method} ${route.path}`, status: res.status };
  };

  it("sees the tenant routes it must guard", () => {
    // A floor, so an empty enumeration cannot pass the loops below.
    const names = routes.map((r) => `${r.method} ${r.path}`);
    expect(names).toEqual(
      expect.arrayContaining([
        "POST /assign-license",
        "POST /migrate-to-free",
        "POST /trial",
        "GET /users-with-license",
        "GET /portal/:organizationId/:teamId",
        "GET /validate-org-license",
      ]),
    );
  });

  describe(`${SIGNATURE_MODE_ENV}=enforce`, () => {
    beforeAll(() => {
      process.env[SIGNATURE_MODE_ENV] = "enforce";
    });

    it("answers 401 to an unsigned call on every tenant route", async () => {
      for (const route of routes.filter((r) => !isUnsigned(r))) {
        expect(await call(route, { signed: false })).toEqual({
          route: `${route.method} ${route.path}`,
          status: 401,
        });
      }
    });

    it("lets a signed call through on every route", async () => {
      for (const route of routes) {
        expect(await call(route, { signed: true })).toEqual({
          route: `${route.method} ${route.path}`,
          status: 200,
        });
      }
    });

    it("leaves Stripe's webhook and the tenant-less reads open", async () => {
      const open = routes.filter(isUnsigned);
      expect(open.map((r) => `${r.method} ${r.path}`).sort()).toEqual([
        "GET /plans",
        "GET /trial-terms",
        "POST /webhook",
      ]);
      for (const route of open) {
        expect((await call(route, { signed: false })).status).toBe(200);
      }
    });
  });

  describe(`${SIGNATURE_MODE_ENV} unset (report, the rollout default)`, () => {
    beforeAll(() => {
      delete process.env[SIGNATURE_MODE_ENV];
    });

    it("lets an unsigned call through and logs that it would be rejected", async () => {
      const route = { method: "POST", path: "/migrate-to-free" };
      expect((await call(route, { signed: false })).status).toBe(200);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining(
          "[billing-signature] would reject (missing): POST /migrate-to-free",
        ),
      );
    });

    it("logs nothing for a signed call", async () => {
      await call({ method: "POST", path: "/assign-license" }, { signed: true });
      expect(warn).not.toHaveBeenCalled();
    });
  });
});
