// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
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

const MAIN_SCHEMA_SQL = readFileSync(
  path.resolve(process.cwd(), "docs/schema.sql"),
  "utf8",
);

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
        "INSERT INTO users (id, email, name) VALUES ('user-1', 'user-1@example.com', 'User One')",
      )
      .run();
    mainDb
      .prepare(
        "INSERT INTO teams (id, name, slug, owner_user_id) VALUES ('team-1', 'Team One', 'team-one', 'user-1')",
      )
      .run();
    mainDb
      .prepare(
        "INSERT INTO site_identities (site_pk, site_id) VALUES (1, 'site-1')",
      )
      .run();
    mainDb
      .prepare(
        "INSERT INTO sites (id, team_id, name, domain) VALUES ('site-1', 'team-1', 'Site One', 'example.com')",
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
