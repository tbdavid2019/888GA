import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { IngestDurableObject } from "@/lib/edge/ingest/durable-object";
import type { Env } from "@/lib/edge/types";

import { createNodeD1Database } from "./d1-shim";
import type { GatewayWebSocket } from "./ws-server";

export interface DoRequestOverrides {
  readonly visitorDailySalt?: string;
  readonly sessionWindowMinutes?: string;
  readonly e2e?: string;
}

class NodeSqlCursor<
  T extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly rowsRead: number;
  readonly rowsWritten: number;

  constructor(
    private readonly rows: T[],
    rowsRead: number,
    rowsWritten: number,
  ) {
    this.rowsRead = rowsRead;
    this.rowsWritten = rowsWritten;
  }

  toArray(): T[] {
    return this.rows;
  }
}

class GatewayWebSocketAdapter {
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>();
  private attachment: unknown = null;
  private upstream: GatewayWebSocket | null = null;
  private pendingMessages: Array<string | Uint8Array | ArrayBuffer> = [];
  readyState = 1;

  attach(socket: GatewayWebSocket): void {
    this.upstream = socket;
    this.readyState = socket.readyState;
    for (const [type, set] of this.listeners) {
      for (const listener of set) {
        socket.addEventListener(type, listener);
      }
    }
    if (socket.readyState !== 1) {
      this.pendingMessages = [];
      this.readyState = 3;
      this.emitLocal("close", { type: "close", code: 1006, reason: "" });
      return;
    }
    socket.addEventListener("close", () => {
      this.readyState = 3;
    });
    socket.serializeAttachment(this.attachment);
    for (const queued of this.pendingMessages) {
      try {
        socket.send(queued);
      } catch {
        this.readyState = 3;
        break;
      }
    }
    this.pendingMessages = [];
  }

  private emitLocal(type: string, event: unknown): void {
    const set = this.listeners.get(type);
    if (!set) return;
    for (const listener of set) {
      try {
        listener(event);
      } catch {
        // Isolate individual socket listener failures.
      }
    }
  }

  serializeAttachment(value: unknown): void {
    this.attachment = value;
    this.upstream?.serializeAttachment(value);
  }

  deserializeAttachment(): unknown {
    return this.upstream
      ? this.upstream.deserializeAttachment()
      : this.attachment;
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
    this.upstream?.addEventListener(type, listener);
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
    this.upstream?.removeEventListener(type, listener);
  }

  send(data: string | Uint8Array | ArrayBuffer): void {
    if (this.readyState !== 1) {
      return;
    }
    if (this.upstream) {
      this.upstream.send(data);
      return;
    }
    this.pendingMessages.push(data);
  }

  close(code?: number, reason?: string): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    if (this.upstream) {
      this.upstream.close(code, reason);
      return;
    }
    this.pendingMessages = [];
    this.emitLocal("close", {
      type: "close",
      code: code ?? 1000,
      reason: reason ?? "",
    });
  }
}

const pendingSocketStorage = new AsyncLocalStorage<{
  adapter: GatewayWebSocketAdapter | null;
}>();
let runtimeShimsInstalled = false;

export function installGatewayWebSocketShims(): void {
  if (runtimeShimsInstalled) return;
  runtimeShimsInstalled = true;

  const g = globalThis as Record<string, unknown>;
  if (typeof g.WebSocketPair !== "function") {
    g.WebSocketPair = class NodeWebSocketPair {
      0: GatewayWebSocketAdapter;
      1: GatewayWebSocketAdapter;

      constructor() {
        const store = pendingSocketStorage.getStore();
        const server = store?.adapter ?? new GatewayWebSocketAdapter();
        if (store) {
          store.adapter = null;
        }
        this[0] = server;
        this[1] = server;
      }
    };
  }

  const NativeResponse = globalThis.Response;
  class GatewayResponse extends NativeResponse {
    readonly webSocket: WebSocket | null = null;

    constructor(
      body?: BodyInit | null,
      init?: ResponseInit & { webSocket?: WebSocket | null },
    ) {
      if (init?.status === 101) {
        super(null, { status: 200, headers: init.headers });
        Object.defineProperty(this, "status", { value: 101 });
        this.webSocket = init.webSocket ?? null;
        return;
      }
      super(body, init);
    }
  }
  globalThis.Response = GatewayResponse as unknown as typeof Response;
}

class SiteDoRuntime {
  readonly siteKey: string;
  private readonly db: DatabaseSync;
  private readonly doInstance: IngestDurableObject;
  private readonly baseEnv: Partial<Env>;
  private readonly doEnv: Env;
  private readonly sockets = new Set<GatewayWebSocketAdapter>();
  private txDepth = 0;
  private concurrencyChain: Promise<unknown> = Promise.resolve();
  private alarmTimer: ReturnType<typeof setTimeout> | null = null;
  private alarmAtMs: number | null = null;
  private lastUsedAt = Date.now();

  constructor(
    siteKey: string,
    dbPath: string,
    mainD1: D1Database,
    baseEnv: Partial<Env>,
  ) {
    this.siteKey = siteKey;
    this.baseEnv = baseEnv;
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA temp_store = MEMORY;
      CREATE TABLE IF NOT EXISTS _gateway_alarm (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        alarm_at INTEGER
      );
    `);
    const existingAlarm = this.db
      .prepare("SELECT alarm_at FROM _gateway_alarm WHERE id = 1")
      .get() as { alarm_at?: number | null } | undefined;
    if (typeof existingAlarm?.alarm_at === "number") {
      this.alarmAtMs = existingAlarm.alarm_at;
    }

    const storageSql = {
      exec: (query: string, ...bindings: unknown[]) => {
        const stmt = this.db.prepare(query);
        const sanitized = bindings.map((item) =>
          typeof item === "boolean" ? (item ? 1 : 0) : (item ?? null),
        ) as Array<string | number | bigint | Uint8Array | null>;
        const cols = typeof stmt.columns === "function" ? stmt.columns() : null;
        const returnsRows = cols
          ? cols.length > 0
          : /^(?:SELECT|PRAGMA|WITH|EXPLAIN)\b/i.test(query.trimStart()) ||
            /\bRETURNING\b/i.test(query);
        if (returnsRows) {
          const rows = stmt
            .all(...sanitized)
            .map((row) => ({ ...row }) as Record<string, unknown>);
          return new NodeSqlCursor(rows, rows.length, 0);
        }
        const result = stmt.run(...sanitized);
        const changes = Number(result.changes ?? 0);
        return new NodeSqlCursor([], 0, changes);
      },
      get databaseSize(): number {
        return 0;
      },
    };

    Object.defineProperty(storageSql, "databaseSize", {
      get: () => {
        const countRow = this.db.prepare("PRAGMA page_count").get() as
          { page_count?: number } | undefined;
        const sizeRow = this.db.prepare("PRAGMA page_size").get() as
          { page_size?: number } | undefined;
        return (
          Number(countRow?.page_count ?? 0) * Number(sizeRow?.page_size ?? 4096)
        );
      },
    });

    const storage = {
      sql: storageSql,
      transactionSync: <T>(closure: () => T): T => {
        const savepoint = this.txDepth > 0 ? `sp_${this.txDepth}` : null;
        this.txDepth += 1;
        this.db.exec(savepoint ? `SAVEPOINT ${savepoint}` : "BEGIN IMMEDIATE");
        try {
          const value = closure();
          this.db.exec(savepoint ? `RELEASE SAVEPOINT ${savepoint}` : "COMMIT");
          return value;
        } catch (error) {
          try {
            this.db.exec(
              savepoint
                ? `ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint}`
                : "ROLLBACK",
            );
          } catch {
            // Ignore rollback failures when no transaction remains.
          }
          throw error;
        } finally {
          this.txDepth -= 1;
        }
      },
      getAlarm: async () => this.alarmAtMs,
      setAlarm: async (scheduledTime: number | Date) => {
        const at =
          scheduledTime instanceof Date
            ? scheduledTime.getTime()
            : Number(scheduledTime);
        this.alarmAtMs = at;
        this.db
          .prepare(
            "INSERT INTO _gateway_alarm (id, alarm_at) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET alarm_at = excluded.alarm_at",
          )
          .run(at);
        this.scheduleAlarmTimer(at);
      },
      deleteAlarm: async () => {
        this.alarmAtMs = null;
        this.db.prepare("DELETE FROM _gateway_alarm WHERE id = 1").run();
        if (this.alarmTimer) {
          clearTimeout(this.alarmTimer);
          this.alarmTimer = null;
        }
      },
    };

    const doState = {
      id: { toString: () => this.siteKey, name: this.siteKey },
      storage,
      waitUntil: (promise: Promise<unknown>) => {
        void promise.catch((error) => {
          console.error(`[gateway:${this.siteKey}] waitUntil error:`, error);
        });
      },
      blockConcurrencyWhile: <T>(fn: () => Promise<T>): Promise<T> => {
        const next = this.concurrencyChain.then(fn, fn);
        this.concurrencyChain = next.catch(() => undefined);
        return next;
      },
      acceptWebSocket: (ws: GatewayWebSocketAdapter) => {
        this.sockets.add(ws);
        ws.addEventListener("close", () => {
          this.sockets.delete(ws);
        });
      },
      getWebSockets: () =>
        Array.from(this.sockets).filter((socket) => socket.readyState === 1),
    } as unknown as DurableObjectState;

    this.doEnv = {
      ...baseEnv,
      DB: mainD1,
    } as Env;

    this.doInstance = new IngestDurableObject(doState, this.doEnv);

    if (this.alarmAtMs !== null) {
      this.scheduleAlarmTimer(this.alarmAtMs);
    }
  }

  private scheduleAlarmTimer(targetMs: number): void {
    if (this.alarmTimer) {
      clearTimeout(this.alarmTimer);
      this.alarmTimer = null;
    }
    const delayMs = Math.min(
      2_147_483_647,
      Math.max(25, targetMs - Date.now()),
    );
    this.alarmTimer = setTimeout(() => {
      this.alarmTimer = null;
      void this.triggerAlarm();
    }, delayMs);
    this.alarmTimer.unref?.();
  }

  private async triggerAlarm(): Promise<void> {
    if (this.alarmAtMs !== null && this.alarmAtMs > Date.now() + 25) {
      this.scheduleAlarmTimer(this.alarmAtMs);
      return;
    }
    const firedAt = this.alarmAtMs;
    this.alarmAtMs = null;
    try {
      await this.doInstance.alarm();
      if (this.alarmAtMs === null) {
        this.db.prepare("DELETE FROM _gateway_alarm WHERE id = 1").run();
      }
    } catch (error) {
      console.error(
        `[gateway:${this.siteKey}] alarm error (scheduled=${firedAt}):`,
        error,
      );
      if (this.alarmAtMs === null) {
        const retryAt = Date.now() + 60_000;
        this.alarmAtMs = retryAt;
        try {
          this.db
            .prepare(
              "INSERT INTO _gateway_alarm (id, alarm_at) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET alarm_at = excluded.alarm_at",
            )
            .run(retryAt);
          this.scheduleAlarmTimer(retryAt);
        } catch (persistError) {
          console.error(
            `[gateway:${this.siteKey}] failed to persist alarm retry:`,
            persistError,
          );
        }
      }
    }
  }

  get pendingAlarmAtMs(): number | null {
    return this.alarmAtMs;
  }

  isIdle(now: number, maxIdleMs: number): boolean {
    return (
      this.sockets.size === 0 &&
      this.alarmAtMs === null &&
      now - this.lastUsedAt >= maxIdleMs
    );
  }

  touch(): void {
    this.lastUsedAt = Date.now();
  }

  applyOverrides(overrides?: DoRequestOverrides): void {
    if (overrides?.visitorDailySalt) {
      this.doEnv.VISITOR_DAILY_SALT_DERIVED = overrides.visitorDailySalt;
    } else if (this.baseEnv.VISITOR_DAILY_SALT_DERIVED !== undefined) {
      this.doEnv.VISITOR_DAILY_SALT_DERIVED =
        this.baseEnv.VISITOR_DAILY_SALT_DERIVED;
    } else {
      delete this.doEnv.VISITOR_DAILY_SALT_DERIVED;
    }
    if (overrides?.sessionWindowMinutes) {
      this.doEnv.SESSION_WINDOW_MINUTES = overrides.sessionWindowMinutes;
    } else if (this.baseEnv.SESSION_WINDOW_MINUTES !== undefined) {
      this.doEnv.SESSION_WINDOW_MINUTES = this.baseEnv.SESSION_WINDOW_MINUTES;
    } else {
      delete this.doEnv.SESSION_WINDOW_MINUTES;
    }
    if (overrides?.e2e) {
      this.doEnv.GA888_E2E = overrides.e2e;
    } else if (this.baseEnv.GA888_E2E !== undefined) {
      this.doEnv.GA888_E2E = this.baseEnv.GA888_E2E;
    } else {
      delete this.doEnv.GA888_E2E;
    }
  }

  async fetch(
    request: Request,
    overrides?: DoRequestOverrides,
  ): Promise<Response> {
    this.touch();
    this.applyOverrides(overrides);
    return this.doInstance.fetch(request);
  }

  async handleWebSocket(
    url: URL,
    socket: GatewayWebSocket,
    overrides?: DoRequestOverrides,
  ): Promise<void> {
    this.touch();
    this.applyOverrides(overrides);
    const adapter = new GatewayWebSocketAdapter();
    const store = { adapter: adapter as GatewayWebSocketAdapter | null };
    const response = await pendingSocketStorage.run(store, () =>
      this.doInstance.fetch(
        new Request(url.toString(), {
          method: "GET",
          headers: { upgrade: "websocket" },
        }),
      ),
    );
    store.adapter = null;
    if (response.status !== 101) {
      adapter.close(1011, "Upgrade rejected");
      socket.close(1011, "Upgrade rejected");
      return;
    }
    adapter.attach(socket);
  }

  close(): void {
    if (this.alarmTimer) {
      clearTimeout(this.alarmTimer);
      this.alarmTimer = null;
    }
    for (const ws of this.sockets) {
      ws.close(1001, "Gateway shutting down");
    }
    this.db.close();
  }
}

/**
 * Manages per-site `IngestDurableObject` runtimes inside the Node SQLite gateway
 * and persists their buffer state and alarms on local NVMe storage.
 */
export class GatewayDoHost {
  private readonly ingestDir: string;
  private readonly registryPath: string;
  private readonly mainD1: D1Database;
  private readonly baseEnv: Partial<Env>;
  private readonly runtimes = new Map<string, SiteDoRuntime>();
  private registry: Record<string, string> = {};

  constructor(dataDir: string, mainDb: DatabaseSync, baseEnv: Partial<Env>) {
    installGatewayWebSocketShims();
    this.ingestDir = path.join(dataDir, "ingest");
    mkdirSync(this.ingestDir, { recursive: true });
    this.registryPath = path.join(this.ingestDir, "sites-registry.json");
    this.mainD1 = createNodeD1Database(mainDb);
    this.baseEnv = baseEnv;
    this.loadRegistry();
  }

  private siteFileName(siteKey: string): string {
    const hash = createHash("sha256")
      .update(siteKey)
      .digest("hex")
      .slice(0, 24);
    const slug = siteKey.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 24) || "site";
    return `${slug}-${hash}.sqlite`;
  }

  private loadRegistry(): void {
    try {
      const parsed = JSON.parse(
        readFileSync(this.registryPath, "utf8"),
      ) as Record<string, string>;
      if (parsed && typeof parsed === "object") {
        this.registry = parsed;
      }
    } catch {
      this.registry = {};
    }
  }

  private saveRegistry(): void {
    const tmpPath = `${this.registryPath}.tmp.${process.pid}.${Date.now()}`;
    writeFileSync(tmpPath, JSON.stringify(this.registry, null, 2));
    renameSync(tmpPath, this.registryPath);
  }

  private hasPendingAlarm(dbPath: string): boolean {
    let probe: DatabaseSync | null = null;
    try {
      probe = new DatabaseSync(dbPath, { readOnly: true });
      const row = probe
        .prepare("SELECT alarm_at FROM _gateway_alarm WHERE id = 1")
        .get() as { alarm_at?: number | null } | undefined;
      return typeof row?.alarm_at === "number";
    } catch {
      return false;
    } finally {
      try {
        probe?.close();
      } catch {
        // Ignore close errors on read-only probe.
      }
    }
  }

  restorePendingAlarms(): number {
    let restored = 0;
    const files = new Set(readdirSync(this.ingestDir));
    for (const [siteKey, fileName] of Object.entries(this.registry)) {
      if (!files.has(fileName)) continue;
      const dbPath = path.join(this.ingestDir, fileName);
      if (!this.hasPendingAlarm(dbPath)) continue;
      const runtime = this.getRuntime(siteKey);
      if (runtime.pendingAlarmAtMs !== null) {
        restored += 1;
      }
    }
    return restored;
  }

  evictIdleRuntimes(maxIdleMs = 15 * 60_000, maxRuntimes = 200): number {
    if (this.runtimes.size <= maxRuntimes) return 0;
    const now = Date.now();
    let evicted = 0;
    for (const [siteKey, runtime] of this.runtimes) {
      if (this.runtimes.size <= maxRuntimes) break;
      if (!runtime.isIdle(now, maxIdleMs)) continue;
      runtime.close();
      this.runtimes.delete(siteKey);
      evicted += 1;
    }
    return evicted;
  }

  getRuntime(siteKey: string): SiteDoRuntime {
    const existing = this.runtimes.get(siteKey);
    if (existing) {
      existing.touch();
      return existing;
    }

    this.evictIdleRuntimes();
    const fileName = this.registry[siteKey] || this.siteFileName(siteKey);
    if (this.registry[siteKey] !== fileName) {
      this.registry[siteKey] = fileName;
      this.saveRegistry();
    }
    const dbPath = path.join(this.ingestDir, fileName);
    const runtime = new SiteDoRuntime(
      siteKey,
      dbPath,
      this.mainD1,
      this.baseEnv,
    );
    this.runtimes.set(siteKey, runtime);
    return runtime;
  }

  activeCount(): number {
    return this.runtimes.size;
  }

  closeAll(): void {
    for (const runtime of this.runtimes.values()) {
      runtime.close();
    }
    this.runtimes.clear();
  }
}
