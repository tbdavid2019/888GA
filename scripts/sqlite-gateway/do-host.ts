import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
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
    socket.serializeAttachment(this.attachment);
    for (const queued of this.pendingMessages) {
      socket.send(queued);
    }
    this.pendingMessages = [];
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

  send(data: string | Uint8Array | ArrayBuffer): void {
    if (this.upstream) {
      this.upstream.send(data);
      return;
    }
    this.pendingMessages.push(data);
  }

  close(code?: number, reason?: string): void {
    this.readyState = 3;
    this.upstream?.close(code, reason);
  }
}

let activePendingSocket: GatewayWebSocketAdapter | null = null;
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
        const server = activePendingSocket ?? new GatewayWebSocketAdapter();
        activePendingSocket = null;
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
  private readonly doEnv: Env;
  private readonly sockets = new Set<GatewayWebSocketAdapter>();
  private txDepth = 0;
  private concurrencyChain: Promise<unknown> = Promise.resolve();
  private alarmTimer: ReturnType<typeof setTimeout> | null = null;
  private alarmAtMs: number | null = null;

  constructor(
    siteKey: string,
    dbPath: string,
    mainD1: D1Database,
    baseEnv: Partial<Env>,
  ) {
    this.siteKey = siteKey;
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
        const normalized = query.trimStart().toUpperCase();
        const stmt = this.db.prepare(query);
        const sanitized = bindings.map((item) =>
          typeof item === "boolean" ? (item ? 1 : 0) : (item ?? null),
        ) as Array<string | number | bigint | Uint8Array | null>;
        if (
          normalized.startsWith("SELECT") ||
          normalized.startsWith("PRAGMA") ||
          normalized.startsWith("WITH") ||
          normalized.startsWith("EXPLAIN")
        ) {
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
    this.db.prepare("DELETE FROM _gateway_alarm WHERE id = 1").run();
    try {
      await this.doInstance.alarm();
    } catch (error) {
      console.error(
        `[gateway:${this.siteKey}] alarm error (scheduled=${firedAt}):`,
        error,
      );
    }
  }

  applyOverrides(overrides?: DoRequestOverrides): void {
    if (!overrides) return;
    if (overrides.visitorDailySalt) {
      this.doEnv.VISITOR_DAILY_SALT_DERIVED = overrides.visitorDailySalt;
    }
    if (overrides.sessionWindowMinutes) {
      this.doEnv.SESSION_WINDOW_MINUTES = overrides.sessionWindowMinutes;
    }
    if (overrides.e2e) {
      this.doEnv.GA888_E2E = overrides.e2e;
    }
  }

  async fetch(
    request: Request,
    overrides?: DoRequestOverrides,
  ): Promise<Response> {
    this.applyOverrides(overrides);
    return this.doInstance.fetch(request);
  }

  async handleWebSocket(
    url: URL,
    socket: GatewayWebSocket,
    overrides?: DoRequestOverrides,
  ): Promise<void> {
    this.applyOverrides(overrides);
    const adapter = new GatewayWebSocketAdapter();
    activePendingSocket = adapter;
    const response = await this.doInstance.fetch(
      new Request(url.toString(), {
        method: "GET",
        headers: { upgrade: "websocket" },
      }),
    );
    activePendingSocket = null;
    if (response.status !== 101) {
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
    writeFileSync(this.registryPath, JSON.stringify(this.registry, null, 2));
  }

  restorePendingAlarms(): number {
    let restored = 0;
    const files = new Set(readdirSync(this.ingestDir));
    for (const [siteKey, fileName] of Object.entries(this.registry)) {
      if (!files.has(fileName)) continue;
      const runtime = this.getRuntime(siteKey);
      void runtime;
      restored += 1;
    }
    return restored;
  }

  getRuntime(siteKey: string): SiteDoRuntime {
    const existing = this.runtimes.get(siteKey);
    if (existing) return existing;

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
