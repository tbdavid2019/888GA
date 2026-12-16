// @vitest-environment node
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import {
  createNodeD1Database,
  executeRemoteD1Batch,
  executeRemoteD1Exec,
  executeRemoteD1Query,
} from "../d1-shim";
import { GatewayDoHost } from "../do-host";

const MAIN_SCHEMA_SQL = `
  CREATE TABLE site_identities (
    site_pk INTEGER PRIMARY KEY AUTOINCREMENT,
    site_id TEXT NOT NULL UNIQUE
  );
  CREATE TABLE sites (
    id TEXT PRIMARY KEY,
    site_pk INTEGER NOT NULL UNIQUE,
    user_id TEXT NOT NULL,
    name TEXT NOT NULL,
    domain TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE visits (
    visit_id TEXT PRIMARY KEY,
    site_id TEXT NOT NULL,
    site_pk INTEGER NOT NULL,
    visitor_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    status TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    last_activity_at INTEGER NOT NULL,
    ended_at INTEGER,
    finalized_at INTEGER,
    duration_ms INTEGER,
    duration_source TEXT,
    exit_reason TEXT,
    pathname TEXT NOT NULL,
    query_string TEXT NOT NULL DEFAULT '',
    hash_fragment TEXT NOT NULL DEFAULT '',
    hostname TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    referrer_url TEXT NOT NULL DEFAULT '',
    referrer_host TEXT NOT NULL DEFAULT '',
    utm_source TEXT NOT NULL DEFAULT '',
    utm_medium TEXT NOT NULL DEFAULT '',
    utm_campaign TEXT NOT NULL DEFAULT '',
    utm_term TEXT NOT NULL DEFAULT '',
    utm_content TEXT NOT NULL DEFAULT '',
    is_eu INTEGER NOT NULL DEFAULT 0,
    country TEXT NOT NULL DEFAULT '',
    region TEXT NOT NULL DEFAULT '',
    region_code TEXT NOT NULL DEFAULT '',
    city TEXT NOT NULL DEFAULT '',
    continent TEXT NOT NULL DEFAULT '',
    latitude REAL,
    longitude REAL,
    postal_code TEXT NOT NULL DEFAULT '',
    metro_code TEXT NOT NULL DEFAULT '',
    timezone TEXT NOT NULL DEFAULT '',
    as_organization TEXT NOT NULL DEFAULT '',
    ua_raw TEXT NOT NULL DEFAULT '',
    browser TEXT NOT NULL DEFAULT '',
    browser_version TEXT NOT NULL DEFAULT '',
    os TEXT NOT NULL DEFAULT '',
    os_version TEXT NOT NULL DEFAULT '',
    device_type TEXT NOT NULL DEFAULT '',
    screen_width INTEGER,
    screen_height INTEGER,
    language TEXT NOT NULL DEFAULT '',
    user_id TEXT,
    user_name TEXT,
    perf_ttfb_ms REAL,
    perf_fcp_ms REAL,
    perf_lcp_ms REAL,
    perf_cls REAL,
    perf_inp_ms REAL,
    ae_synced_at INTEGER,
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    updated_at INTEGER NOT NULL DEFAULT (unixepoch())
  );
  CREATE TABLE custom_events (
    event_id TEXT PRIMARY KEY,
    site_id TEXT NOT NULL,
    site_pk INTEGER NOT NULL,
    visit_id TEXT NOT NULL,
    occurred_at INTEGER NOT NULL,
    event_name TEXT NOT NULL,
    event_data_json TEXT NOT NULL DEFAULT '{}',
    user_id TEXT NOT NULL DEFAULT '',
    ae_synced_at INTEGER,
    created_at INTEGER NOT NULL DEFAULT (unixepoch())
  );
  CREATE TABLE visit_custom_event_names (
    visit_id TEXT NOT NULL,
    event_name_id INTEGER NOT NULL,
    PRIMARY KEY (visit_id, event_name_id)
  );
  CREATE TABLE custom_event_name_dictionary (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE
  );
  CREATE TABLE hourly_rollups (
    site_id TEXT NOT NULL,
    site_pk INTEGER NOT NULL,
    hour_ts INTEGER NOT NULL,
    views INTEGER NOT NULL DEFAULT 0,
    sessions INTEGER NOT NULL DEFAULT 0,
    bounces INTEGER NOT NULL DEFAULT 0,
    total_duration_ms INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (site_id, hour_ts)
  );
`;

describe("sqlite gateway d1-shim and do-host", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports D1 query, batch transactions, rollback, and exec over node:sqlite", async () => {
    const db = new DatabaseSync(":memory:");
    db.exec(
      "CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT, flag INTEGER);",
    );

    const insertRes = executeRemoteD1Query(db, {
      sql: "INSERT INTO items (id, label, flag) VALUES (?, ?, ?) RETURNING id, label",
      bindings: [1, "alpha", true],
      mode: "all",
    }) as D1Result<Record<string, unknown>>;
    expect(insertRes.results).toEqual([{ id: 1, label: "alpha" }]);

    const batchRes = executeRemoteD1Batch(db, {
      statements: [
        {
          sql: "INSERT INTO items (id, label, flag) VALUES (?, ?, ?)",
          bindings: [2, "beta", false],
        },
        { sql: "SELECT label FROM items ORDER BY id ASC", bindings: [] },
      ],
    });
    expect(batchRes.results[1]?.results).toEqual([
      { label: "alpha" },
      { label: "beta" },
    ]);

    expect(() =>
      executeRemoteD1Batch(db, {
        statements: [
          { sql: "INSERT INTO items (id, label) VALUES (3, 'gamma')" },
          { sql: "INSERT INTO items (id, label) VALUES (1, 'duplicate')" },
        ],
      }),
    ).toThrow();

    const firstAfterRollback = executeRemoteD1Query(db, {
      sql: "SELECT COUNT(*) AS total FROM items",
      mode: "first",
      columnName: "total",
    }) as { row: number };
    expect(firstAfterRollback.row).toBe(2);

    const rawRes = executeRemoteD1Query(db, {
      sql: "SELECT id, label FROM items ORDER BY id ASC",
      mode: "raw",
      columnNames: true,
    }) as { rows: unknown[][] };
    expect(rawRes.rows).toEqual([
      ["id", "label"],
      [1, "alpha"],
      [2, "beta"],
    ]);

    const execRes = executeRemoteD1Exec(db, {
      sql: "CREATE TABLE extra (x INTEGER); INSERT INTO extra VALUES (9);",
    });
    expect(execRes.count).toBe(2);

    const nodeD1 = createNodeD1Database(db);
    expect(
      await nodeD1.prepare("SELECT COUNT(*) as c FROM extra").first("c"),
    ).toBe(1);
    db.close();
  });

  it("persists ingest, flushes to main.sqlite, and serves realtime snapshots on GatewayDoHost", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "888ga-gw-"));
    tempDirs.push(dir);
    const mainDb = new DatabaseSync(path.join(dir, "main.sqlite"));
    mainDb.exec(MAIN_SCHEMA_SQL);
    mainDb
      .prepare(
        "INSERT INTO site_identities (site_pk, site_id) VALUES (1, 'site-1')",
      )
      .run();
    mainDb
      .prepare(
        "INSERT INTO sites (id, site_pk, user_id, name) VALUES ('site-1', 1, 'user-1', 'Site One')",
      )
      .run();

    const host = new GatewayDoHost(dir, mainDb, {
      SESSION_WINDOW_MINUTES: "30",
      GA888_E2E: "1",
    });
    const runtime = host.getRuntime("site-1");
    const now = Date.now();
    const ingestResp = await runtime.fetch(
      new Request("https://ingest.internal/ingest", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          request: {
            method: "POST",
            url: "https://insightflare.example/api/collect",
            headers: {
              "user-agent": "Mozilla/5.0",
              "x-forwarded-for": "203.0.113.5",
            },
            cf: { country: "TW" },
            body: "{}",
            receivedAt: now,
          },
          client: {
            siteId: "site-1",
            kind: "pageview",
            visitId: "visit-1",
            timestamp: now,
            startedAt: now,
            pathname: "/pricing",
            hostname: "example.com",
            title: "Pricing",
          },
          trace: {
            id: "trace-1",
            source: "collect",
            acceptedAt: now,
          },
        }),
      }),
      {
        visitorDailySalt: "unit-salt",
        e2e: "1",
      },
    );
    expect(ingestResp.status).toBe(202);

    const flushResp = await runtime.fetch(
      new Request("https://ingest.internal/flush?force=1", {
        method: "POST",
      }),
    );
    expect(flushResp.status).toBe(200);

    const snapshotResp = await runtime.fetch(
      new Request(
        `https://ingest.internal/snapshot?from=${now - 60_000}&to=${now + 60_000}&limit=20`,
        { method: "GET" },
      ),
    );
    expect(snapshotResp.status).toBe(200);
    const snapshot = (await snapshotResp.json()) as {
      activeNow: number;
      visits: Array<{ visitId: string; pathname: string }>;
    };
    expect(snapshot.activeNow).toBe(1);
    expect(snapshot.visits[0]?.visitId).toBe("visit-1");

    const row = mainDb
      .prepare(
        "SELECT visit_id, pathname, country FROM visits WHERE visit_id = 'visit-1'",
      )
      .get() as
      { visit_id: string; pathname: string; country: string } | undefined;
    expect(row).toEqual({
      visit_id: "visit-1",
      pathname: "/pricing",
      country: "TW",
    });

    host.closeAll();
    mainDb.close();
  });
});
