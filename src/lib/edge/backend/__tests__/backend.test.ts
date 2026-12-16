import { afterEach, describe, expect, it, vi } from "vitest";

import { createRemoteD1Database } from "@/lib/edge/backend/remote-d1";
import { createRemoteIngestNamespace } from "@/lib/edge/backend/remote-ingest";
import {
  resolveBackendConfig,
  resolveBackendEnv,
} from "@/lib/edge/backend/resolve-env";
import { instrumentEnv } from "@/lib/edge/observability/bindings";
import { createInvocationLogger } from "@/lib/edge/observability/logger";
import type { Env } from "@/lib/edge/types";
import { visitorDailySaltSecret } from "@/lib/secrets";

function makeBaseEnv(overrides: Partial<Env> = {}): Env {
  return {
    DB: {
      prepare: vi.fn(),
      batch: vi.fn(),
      exec: vi.fn(),
      withSession: vi.fn(),
      dump: vi.fn(),
    } as unknown as D1Database,
    INGEST_DO: {
      idFromName: vi.fn((name: string) => ({ name, toString: () => name })),
      idFromString: vi.fn((id: string) => ({ toString: () => id })),
      newUniqueId: vi.fn(),
      get: vi.fn(),
      jurisdiction: vi.fn(),
    } as unknown as DurableObjectNamespace,
    MAIN_SECRET: "unit-test-main-secret",
    ...overrides,
  };
}

describe("dual-mode backend resolution", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("defaults to pure Cloudflare bindings when remote credentials are absent", () => {
    const baseEnv = makeBaseEnv();
    expect(resolveBackendConfig(baseEnv)).toEqual({
      databaseMode: "cf",
      ingestMode: "do",
      remoteUrl: "",
      remoteToken: "",
    });
    expect(resolveBackendEnv(baseEnv)).toBe(baseEnv);
    expect(resolveBackendEnv(undefined as unknown as Env)).toBeUndefined();
    expect(resolveBackendConfig(undefined).databaseMode).toBe("cf");
  });

  it("enables remote bindings automatically when url and token are set and honors explicit overrides", () => {
    const baseEnv = makeBaseEnv({
      REMOTE_SQLITE_URL: "https://sqlite.glsoft.ai/",
      REMOTE_SQLITE_TOKEN: "secret-token",
    });
    expect(resolveBackendConfig(baseEnv)).toEqual({
      databaseMode: "remote",
      ingestMode: "remote",
      remoteUrl: "https://sqlite.glsoft.ai",
      remoteToken: "secret-token",
    });

    const resolved = resolveBackendEnv(baseEnv);
    expect(resolved).not.toBe(baseEnv);
    expect(resolved.DB).not.toBe(baseEnv.DB);
    expect(resolved.INGEST_DO).not.toBe(baseEnv.INGEST_DO);
    expect(resolveBackendEnv(resolved)).toBe(resolved);
    expect(resolveBackendEnv(baseEnv)).toBe(resolved);

    const logger = createInvocationLogger({
      source: "worker",
      trigger: "request",
    });
    const instrumented = instrumentEnv(baseEnv, logger);
    expect(instrumented.DB).not.toBe(baseEnv.DB);

    const cfForced = makeBaseEnv({
      REMOTE_SQLITE_URL: "https://sqlite.glsoft.ai",
      REMOTE_SQLITE_TOKEN: "secret-token",
      DATABASE_BACKEND: "cf",
      INGEST_BACKEND: "do",
    });
    expect(resolveBackendConfig(cfForced).databaseMode).toBe("cf");
    expect(resolveBackendConfig(cfForced).ingestMode).toBe("do");
    expect(resolveBackendEnv(cfForced)).toBe(cfForced);

    const dbOnlyRemote = makeBaseEnv({
      REMOTE_SQLITE_URL: "https://sqlite.glsoft.ai",
      REMOTE_SQLITE_TOKEN: "secret-token",
      DATABASE_BACKEND: "remote",
      INGEST_BACKEND: "do",
    });
    const resolvedDbOnly = resolveBackendEnv(dbOnlyRemote);
    expect(resolvedDbOnly.DB).not.toBe(dbOnlyRemote.DB);
    expect(resolvedDbOnly.INGEST_DO).toBe(dbOnlyRemote.INGEST_DO);
  });

  it("throws when remote mode is requested without credentials", () => {
    const missingCreds = makeBaseEnv({ DATABASE_BACKEND: "remote" });
    expect(() => resolveBackendConfig(missingCreds)).toThrow(
      "REMOTE_SQLITE_URL and REMOTE_SQLITE_TOKEN are required",
    );
  });
});

describe("createRemoteD1Database", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("executes query, batch, exec, raw, withSession, and encodes binary bindings", async () => {
    const calls: Array<{ url: string; body: unknown; auth: string | null }> =
      [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        const headers = new Headers(init?.headers);
        calls.push({
          url,
          body,
          auth: headers.get("authorization"),
        });

        if (url.endsWith("/v1/d1/batch")) {
          return new Response(
            JSON.stringify({
              results: [{ success: true, results: [], meta: { changes: 1 } }],
            }),
            { status: 200 },
          );
        }
        if (url.endsWith("/v1/d1/exec")) {
          return new Response(JSON.stringify({ count: 2, duration: 1.5 }), {
            status: 200,
          });
        }
        if (body?.mode === "first") {
          return new Response(
            JSON.stringify({ row: body.columnName ? 42 : { id: 42 } }),
            { status: 200 },
          );
        }
        if (body?.mode === "raw") {
          return new Response(
            JSON.stringify({
              rows: body.columnNames ? [["id"], [42]] : [[42]],
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            success: true,
            results: [{ id: 42 }],
            meta: { changes: 1, rows_read: 1, rows_written: 1 },
          }),
          { status: 200 },
        );
      }),
    );

    const db = createRemoteD1Database({
      baseUrl: "https://sqlite.glsoft.ai/",
      token: "tok-123",
    });

    const bytes = new Uint8Array([1, 2, 3]);
    const buf = bytes.buffer;
    const allRes = await db
      .prepare("SELECT ? as a, ? as b, ? as c, ? as d, ? as e")
      .bind(undefined, true, buf, bytes.subarray(1), { custom: 1 })
      .all();
    expect(allRes.results).toEqual([{ id: 42 }]);
    expect(calls[0]?.auth).toBe("Bearer tok-123");
    expect(calls[0]?.body).toEqual({
      sql: "SELECT ? as a, ? as b, ? as c, ? as d, ? as e",
      bindings: [
        null,
        true,
        { __b64: "AQID" },
        { __b64: "AgM=" },
        "[object Object]",
      ],
      mode: "all",
    });

    expect(await db.prepare("SELECT 1").run()).toMatchObject({ success: true });
    expect(await db.prepare("SELECT id FROM t").first()).toEqual({ id: 42 });
    expect(await db.prepare("SELECT id FROM t").first("id")).toBe(42);
    expect(await db.prepare("SELECT id FROM t").raw()).toEqual([[42]]);
    expect(
      await db.prepare("SELECT id FROM t").raw({ columnNames: true }),
    ).toEqual([["id"], [42]]);

    expect(await db.batch([])).toEqual([]);
    const batchRes = await db.batch([db.prepare("INSERT INTO t VALUES (1)")]);
    expect(batchRes).toHaveLength(1);
    expect(await db.exec("CREATE TABLE x(id INT); SELECT 1;")).toEqual({
      count: 2,
      duration: 1.5,
    });

    const session = db.withSession();
    expect(session.getBookmark()).toBeNull();
    expect(await session.batch([])).toEqual([]);
    await expect(db.dump()).rejects.toThrow("not supported");
  });

  it("surfaces JSON errors, non-JSON HTTP errors, and incompatible batch statements", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ error: "syntax error near SELECT" }), {
            status: 400,
          }),
        )
        .mockResolvedValueOnce(new Response("bad gateway", { status: 502 }))
        .mockResolvedValueOnce(new Response("", { status: 503 })),
    );

    const db = createRemoteD1Database({
      baseUrl: "https://sqlite.glsoft.ai",
      token: "tok",
    });

    await expect(db.prepare("BAD SQL").all()).rejects.toThrow(
      "syntax error near SELECT",
    );
    await expect(db.prepare("SELECT 1").run()).rejects.toThrow(
      "non-JSON HTTP 502",
    );
    await expect(db.prepare("SELECT 1").first()).rejects.toThrow(
      "failed with HTTP 503",
    );
    await expect(db.batch([{} as D1PreparedStatement])).rejects.toThrow(
      "incompatible D1 client",
    );
  });
});

describe("createRemoteIngestNamespace", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("forwards HTTP and WebSocket upgrades with auth and visitor daily salt", async () => {
    const captured: Array<{
      url: string;
      method: string;
      headers: Record<string, string>;
      body: string;
    }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : null;
        const url = req ? req.url : String(input);
        const headersObj: Record<string, string> = {};
        new Headers(req ? req.headers : init?.headers).forEach((v, k) => {
          headersObj[k] = v;
        });
        const body =
          typeof init?.body === "string"
            ? init.body
            : init?.body instanceof ArrayBuffer
              ? new TextDecoder().decode(init.body)
              : "";
        captured.push({
          url,
          method: req ? req.method : init?.method || "GET",
          headers: headersObj,
          body,
        });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }),
    );

    const env = makeBaseEnv({
      SESSION_WINDOW_MINUTES: "45",
      GA888_E2E: "1",
    });
    const expectedSalt = await visitorDailySaltSecret(env);
    const ns = createRemoteIngestNamespace({
      baseUrl: "https://sqlite.glsoft.ai/",
      token: "tok-ingest",
      env,
    });

    const idA = ns.idFromName("site/alpha");
    const idB = ns.idFromString("site-beta");
    expect(idA.equals(ns.idFromName("site/alpha"))).toBe(true);
    expect(ns.newUniqueId().toString().length).toBeGreaterThan(0);

    const stubA = ns.jurisdiction("eu").get(idA);
    await stubA.fetch("https://ingest.internal/ingest", {
      method: "POST",
      headers: {
        host: "ingest.internal",
        "content-type": "application/json",
      },
      body: JSON.stringify({ hello: "world" }),
    });

    expect(captured[0]).toMatchObject({
      url: "https://sqlite.glsoft.ai/v1/do/site%2Falpha/ingest",
      method: "POST",
      body: '{"hello":"world"}',
    });
    expect(captured[0]?.headers.authorization).toBe("Bearer tok-ingest");
    expect(captured[0]?.headers["x-888ga-visitor-salt"]).toBe(expectedSalt);
    expect(captured[0]?.headers["x-888ga-session-window-minutes"]).toBe("45");
    expect(captured[0]?.headers["x-888ga-e2e"]).toBe("1");
    expect(captured[0]?.headers.host).toBeUndefined();

    const stubB = ns.get(idB);
    await stubB.fetch(new URL("https://ingest.internal/snapshot?limit=10"));
    expect(captured[1]?.url).toBe(
      "https://sqlite.glsoft.ai/v1/do/site-beta/snapshot?limit=10",
    );

    await stubB.fetch("https://ingest.internal/ws?siteId=site-beta", {
      headers: {
        host: "example.com",
        upgrade: "websocket",
        connection: "Upgrade",
        "sec-websocket-key": "abc==",
      },
    });
    expect(captured[2]?.url).toBe(
      "https://sqlite.glsoft.ai/v1/do/site-beta/ws?siteId=site-beta",
    );
    expect(captured[2]?.headers.upgrade).toBe("websocket");
    expect(captured[2]?.headers.host).toBeUndefined();
  });
});
