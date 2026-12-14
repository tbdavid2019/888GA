// @vitest-environment node

import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Env } from "@/lib/edge/types";
import { privateDecisionRoutes } from "@/lib/hono/routes/private/decision";
import type { AppEnv, HonoSite } from "@/lib/hono/types";

const checkHealth = vi.hoisted(() => vi.fn());
const diagnoseSiteHealth = vi.hoisted(() => vi.fn());
const triageAnomalyAlert = vi.hoisted(() => vi.fn());
const classifyVisitorBot = vi.hoisted(() => vi.fn());

vi.mock("@/lib/decision", () => ({
  ClefClient: {
    fromEnv: () => ({ checkHealth }),
  },
  diagnoseSiteHealth,
  triageAnomalyAlert,
  classifyVisitorBot,
}));

vi.mock("@/lib/hono/middleware/site", () => ({
  resolvePrivateSiteMiddleware:
    () => async (_c: unknown, next: () => Promise<void>) => {
      await next();
    },
}));

describe("privateDecisionRoutes", () => {
  let activeSite: HonoSite | undefined;
  let app: Hono<AppEnv>;
  const env = {} as Env;

  beforeEach(() => {
    vi.clearAllMocks();
    activeSite = { id: "site-1", name: "Example", domain: "example.test" };
    app = new Hono<AppEnv>();
    app.use("/api/private/decision/*", async (c, next) => {
      if (activeSite) c.set("privateSite", activeSite);
      await next();
    });
    app.route("/api/private/decision", privateDecisionRoutes);
  });

  it("reports Clef upstream health status", async () => {
    checkHealth.mockResolvedValueOnce(true);
    const okRes = await app.fetch(
      new Request("https://app.test/api/private/decision/health"),
      env,
    );
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toMatchObject({
      ok: true,
      data: { status: "ok" },
    });

    checkHealth.mockResolvedValueOnce(false);
    const degradedRes = await app.fetch(
      new Request("https://app.test/api/private/decision/health"),
      env,
    );
    expect(degradedRes.status).toBe(503);
    expect(await degradedRes.json()).toMatchObject({
      ok: true,
      data: { status: "degraded" },
    });
  });

  it("handles POST /site-health validation, inference errors, and full metrics payload", async () => {
    activeSite = undefined;
    const missingSite = await app.fetch(
      new Request("https://app.test/api/private/decision/site-health", {
        method: "POST",
      }),
      env,
    );
    expect(missingSite.status).toBe(400);

    activeSite = { id: "site-1", name: "", domain: "" };
    diagnoseSiteHealth.mockResolvedValueOnce(null);
    const failed = await app.fetch(
      new Request("https://app.test/api/private/decision/site-health", {
        method: "POST",
        body: "[]",
      }),
      env,
    );
    expect(failed.status).toBe(502);

    activeSite = { id: "site-1", name: "Example", domain: "example.test" };
    diagnoseSiteHealth.mockResolvedValueOnce({ status: "healthy", score: 92 });
    const okRes = await app.fetch(
      new Request("https://app.test/api/private/decision/site-health", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          pageviews: 1000,
          visitors: 500,
          bounceRate: 0.32,
          avgDurationSec: 95,
          p95LatencyMs: 120,
          recentErrorRate: 0.01,
          topReferrers: [{ name: "google.com", share: 0.5 }],
          timeRange: "last_7d",
        }),
      }),
      env,
    );
    expect(okRes.status).toBe(200);
    expect(diagnoseSiteHealth).toHaveBeenLastCalledWith(
      expect.objectContaining({
        siteName: "Example",
        domain: "example.test",
        p95LatencyMs: 120,
        recentErrorRate: 0.01,
        timeRangeDescription: "last_7d",
      }),
      expect.anything(),
    );
  });

  it("handles POST /anomaly-triage and POST /bot-defense", async () => {
    const missingMetric = await app.fetch(
      new Request("https://app.test/api/private/decision/anomaly-triage", {
        method: "POST",
        body: "{}",
      }),
      env,
    );
    expect(missingMetric.status).toBe(400);

    triageAnomalyAlert.mockResolvedValueOnce(null);
    const triageFail = await app.fetch(
      new Request("https://app.test/api/private/decision/anomaly-triage", {
        method: "POST",
        body: JSON.stringify({ metric: "pageviews" }),
      }),
      env,
    );
    expect(triageFail.status).toBe(502);

    triageAnomalyAlert.mockResolvedValueOnce({ urgency: "high" });
    const triageOk = await app.fetch(
      new Request("https://app.test/api/private/decision/anomaly-triage", {
        method: "POST",
        body: JSON.stringify({
          siteName: "Example",
          metric: "pageviews",
          window: "last_24h",
          currentValue: 10,
          targetValue: 100,
          operator: "<",
          timestamp: 1700000000,
          timeZone: "UTC",
          context: { note: "spike" },
        }),
      }),
      env,
    );
    expect(triageOk.status).toBe(200);

    classifyVisitorBot.mockResolvedValueOnce(null);
    const botFail = await app.fetch(
      new Request("https://app.test/api/private/decision/bot-defense", {
        method: "POST",
        body: "null",
      }),
      env,
    );
    expect(botFail.status).toBe(502);

    classifyVisitorBot.mockResolvedValueOnce({ classification: "human" });
    const botOk = await app.fetch(
      new Request("https://app.test/api/private/decision/bot-defense", {
        method: "POST",
        body: JSON.stringify({
          userAgent: "Mozilla/5.0",
          path: "/pricing",
          ipAsn: "AS15169",
          requestsPerMin: 5,
          referer: "https://google.com",
          clientHints: { mobile: false },
          headers: { accept: "text/html" },
        }),
      }),
      env,
    );
    expect(botOk.status).toBe(200);
  });
});
