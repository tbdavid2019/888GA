import { DurableObject } from "cloudflare:workers";

import {
  type TrafficVisitSnapshot,
  writeTrafficSessionEndedFact,
  writeTrafficVisitFinalizedFact,
} from "@/lib/edge/analytics-engine/index";
import { instrumentEnv } from "@/lib/edge/observability/bindings";
import {
  createInvocationLogger,
  currentInvocationLogger,
  errorLogData,
  type InvocationLogger,
  runWithInvocationLogger,
} from "@/lib/edge/observability/logger";
import type {
  Env,
  IngestEnvelopePayload,
  NormalizedCustomEvent,
  NormalizedIdentify,
  NormalizedLeave,
  NormalizedPageview,
  NormalizedVisibility,
} from "@/lib/edge/types";

import {
  findRecentVisitorSession as findRecentVisitorSessionInBufferStore,
  getVisitContext as getVisitContextFromBufferStore,
  insertBufferedCustomEvent as insertBufferedCustomEventInBufferStore,
  insertBufferedVisitRow as insertBufferedVisitRowInBufferStore,
  insertCustomEvent as insertCustomEventInBufferStore,
  insertVisit as insertVisitInBufferStore,
  readPersistedVisitRow as readPersistedVisitRowFromBufferStore,
  updateOpenVisitActivity as updateOpenVisitActivityInBufferStore,
} from "./buffer-store";
import { ACTIVE_NOW_WINDOW_MS, D1_FLUSH_INTERVAL_MS } from "./constants";
import { handleIngestDiagnostic } from "./diagnostic";
import {
  advanceWaitingCustomEvents as advanceWaitingCustomEventsHandler,
  handleCustomEvent as handleCustomEventHandler,
  handleIdentify as handleIdentifyEvent,
  handleLeave as handleLeaveEvent,
  handlePageview as handlePageviewEvent,
  handleVisibility as handleVisibilityEvent,
  type IngestEventHandlerContext,
  pushVisibilityRealtimeRecord as pushVisibilityRealtimeRecordHandler,
} from "./event-handlers";
import {
  cleanupBufferedRows as cleanupBufferedRowsInFlushStore,
  flushPendingToD1 as flushPendingToD1InFlushStore,
  flushTimeouts as flushTimeoutsInFlushStore,
} from "./flush";
import { jsonResponse, type RealtimeSnapshotRecord } from "./normalize";
import {
  pushInitialRealtimeSnapshot,
  pushRealtimeRecordToSockets,
  readActiveRealtimeVisitorCount,
  readActiveRealtimeVisits,
  readRecentRealtimeEvents,
  snapshotQueryParams,
} from "./realtime";
import { normalizeIngestRecord } from "./record-normalize";
import { getEarliestDueWork } from "./scheduler";
import type { SqlBinding } from "./sql";
import { IngestSqlAccess } from "./sql-access";
import type {
  BufferedCustomEventInput,
  BufferedVisitRow,
  NormalizeResult,
  RecentVisitorSession,
  StoredOpenVisit,
} from "./types";
import {
  hasOpenVisitsForVisitor,
  readVisitCleanupDueAt,
} from "./visit-cleanup-query";
import { readTrafficVisitSnapshot as readTrafficVisitSnapshotFromDatabase } from "./visit-snapshot-reader";
import {
  getDurableObjectWebSockets,
  WEBSOCKET_ATTACHMENT_VERSION,
  type WebSocketAttachment,
  websocketCloseCode,
} from "./websocket-support";
export class IngestDurableObject extends DurableObject {
  private readonly doState: DurableObjectState;
  private readonly doEnv: Env;
  private readonly schemaReady: Promise<void>;
  private readonly sql: IngestSqlAccess;
  private readonly dictionaryIds = new Map<string, number>();
  private readonly sitePks = new Map<string, number>();
  private activeNowCache: {
    readonly cutoffBucket: number;
    readonly expiresAtMs: number;
    readonly activeNow: number;
  } | null = null;
  private visitCleanupDueAt: number | null | undefined;

  constructor(state: DurableObjectState, env: Env) {
    super(state, env);
    this.doState = state;
    this.doEnv = env;
    this.sql = new IngestSqlAccess(state);
    // Auto responses are Durable Object state configuration rather than
    // per-connection state. Register them during reconstruction so an
    // application-level heartbeat remains handled while the object hibernates
    // and after the constructor runs again.
    this.configureWebSocketAutoResponse();
    this.schemaReady = this.doState.blockConcurrencyWhile(async () => {
      this.sql.initializeSchema();
    });
  }

  private sqlRun(query: string, ...bindings: SqlBinding[]): number {
    return this.sql.sqlRun(query, ...bindings);
  }

  private readTrafficVisitSnapshot(
    siteId: string,
    visitId: string,
  ): TrafficVisitSnapshot | null {
    return readTrafficVisitSnapshotFromDatabase(this.sql, siteId, visitId);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const logger = createInvocationLogger({
      source: "do",
      trigger: "request",
    });
    logger.info("do.request.started");

    try {
      return await runWithInvocationLogger(logger, async () => {
        await logger.measure("do.schema_ready", () => this.schemaReady);
        const response = await this.handleRequest(request, url, logger);
        logger.setRequest({
          route: url.pathname,
          method: request.method,
          status: response.status,
          outcome: response.status >= 400 ? "error" : "ok",
        });
        return response;
      });
    } catch (error) {
      logger.error("do.request.unhandled_error", errorLogData(error));
      logger.setRequest({
        route: url.pathname,
        method: request.method,
        status: 500,
        outcome: "error",
      });
      throw error;
    } finally {
      logger.info("do.request.completed");
      logger.emit();
    }
  }

  private async handleRequest(
    request: Request,
    url: URL,
    logger: InvocationLogger,
  ): Promise<Response> {
    if (url.pathname === "/ws") {
      return this.handleWebSocket(request, url, logger);
    }

    if (url.pathname === "/ingest" && request.method === "POST") {
      return this.handleIngest(request, logger);
    }

    if (url.pathname === "/snapshot" && request.method === "GET") {
      return this.handleSnapshot(url, logger);
    }

    if (url.pathname === "/active" && request.method === "GET") {
      return this.handleActive(logger);
    }

    if (url.pathname === "/diagnostic" && request.method === "GET") {
      return this.handleDiagnostic(logger);
    }

    if (url.pathname === "/reconcile" && request.method === "POST") {
      logger.info("do.alarm.reconcile_internal_started");
      await this.reconcileAlarm(logger);
      logger.info("do.alarm.reconcile_internal_completed");
      return jsonResponse({ ok: true });
    }

    if (url.pathname === "/flush" && request.method === "POST") {
      const force =
        this.doEnv.GA888_E2E === "1" && url.searchParams.get("force") === "1";
      logger.info("do.flush.manual_started");
      await this.runMaintenance(logger, force);
      await this.reconcileAlarm(logger, true);
      logger.info("do.flush.manual_completed");
      return jsonResponse({ ok: true });
    }

    return new Response("Not Found", { status: 404 });
  }

  async alarm(alarmInfo?: {
    retryCount?: number;
    isRetry?: boolean;
  }): Promise<void> {
    const logger = createInvocationLogger({ source: "do", trigger: "alarm" });
    logger.info("do.alarm.started");
    try {
      await runWithInvocationLogger(logger, async () => {
        await logger.measure("do.schema_ready", () => this.schemaReady);
        logger.info("do.alarm.invocation", {
          retryCount: alarmInfo?.retryCount ?? 0,
          isRetry: Boolean(alarmInfo?.isRetry),
        });
        await logger.measure("do.maintenance", () =>
          this.runMaintenance(logger),
        );
        await this.reconcileAlarm(logger, true, alarmInfo);
      });
    } catch (error) {
      try {
        // The alarm platform retries a rejected invocation, but the current
        // alarm may already have been consumed.  Reconcile the remaining
        // backlog as a bounded, one-shot retry before preserving the original
        // maintenance failure for the platform.
        await runWithInvocationLogger(logger, () =>
          this.reconcileAlarm(logger, true, alarmInfo, true),
        );
      } catch (reconcileError) {
        // A storage failure while scheduling recovery must not hide the
        // maintenance error that caused this invocation to fail.
        logger.error("do.alarm.reconcile_failed", errorLogData(reconcileError));
      }
      logger.error("do.alarm.failed", errorLogData(error));
      throw error;
    } finally {
      logger.info("do.alarm.completed");
      logger.emit();
    }
  }

  private async handleIngest(
    request: Request,
    logger: InvocationLogger,
  ): Promise<Response> {
    let envelope: IngestEnvelopePayload;
    try {
      envelope = (await logger.measure("do.request_body_read", () =>
        request.json(),
      )) as IngestEnvelopePayload;
    } catch {
      logger.warn("do.ingest.bad_request");
      return new Response("Bad Request", { status: 400 });
    }

    const traceId = envelope.trace?.id || "";
    logger.setTraceId(traceId || undefined);
    logger.info("do.ingest.received");

    const normalized = await logger.measure("do.ingest.normalize", () =>
      this.normalizeRecord(envelope),
    );
    const record = normalized.record;
    if (!record) {
      if (
        normalized.reason === "waiting_for_visit" &&
        normalized.detail?.buffered === true
      ) {
        await logger.measure("do.alarm.reconcile_waiting", () =>
          this.reconcileAlarm(logger),
        );
      }
      logger.warn(`do.ingest.ignored.${normalized.reason || "unknown"}`);
      return new Response(`ignored:${normalized.reason || "unknown"}`, {
        status: 202,
      });
    }

    // Any accepted record can change the active visitor projection. The
    // one-second /active cache is only a derived read optimization.
    this.activeNowCache = null;

    if (record.kind === "pageview") {
      await logger.measure("do.ingest.pageview", () =>
        this.handlePageview(record, logger),
      );
    } else if (record.kind === "leave") {
      await logger.measure("do.ingest.leave", () =>
        this.handleLeave(record, logger),
      );
    } else if (record.kind === "visibility") {
      await logger.measure("do.ingest.visibility", () =>
        this.handleVisibility(record, logger),
      );
    } else if (record.kind === "identify") {
      await logger.measure("do.ingest.identify", () =>
        this.handleIdentify(record, logger),
      );
    } else {
      await logger.measure("do.ingest.custom_event", () =>
        this.handleCustomEvent(record, logger),
      );
    }

    await logger.measure("do.alarm.reconcile", () =>
      this.reconcileAlarm(logger),
    );
    logger.info("do.ingest.completed");
    return new Response("ok", { status: 202 });
  }

  private async handleWebSocket(
    request: Request,
    _url: URL,
    logger: InvocationLogger,
  ): Promise<Response> {
    const upgradeHeader = request.headers.get("Upgrade");
    if (upgradeHeader !== "websocket") {
      return new Response("Expected websocket upgrade", { status: 426 });
    }

    // Worker 层已验证 Session，此处不再需要额外的 token 验证
    // 如果需要额外的安全层，可以在这里添加站点权限检查

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];

    this.doState.acceptWebSocket(server);
    server.serializeAttachment({
      version: WEBSOCKET_ATTACHMENT_VERSION,
      connectedAtMs: Date.now(),
    } satisfies WebSocketAttachment);
    logger.info("do.websocket.connected");
    if (
      await logger.measure("do.websocket.initial_snapshot", () =>
        this.pushInitialSnapshotToSocket(server, logger),
      )
    ) {
      logger.info("do.websocket.snapshot_sent");
    } else {
      logger.error("do.websocket.snapshot_failed");
    }

    return new Response(null, {
      status: 101,
      webSocket: client,
    });
  }

  private configureWebSocketAutoResponse(): void {
    const setAutoResponse = this.doState.setWebSocketAutoResponse;
    const pairConstructor = (
      globalThis as typeof globalThis & {
        WebSocketRequestResponsePair?: new (
          request: string,
          response: string,
        ) => unknown;
      }
    ).WebSocketRequestResponsePair;
    if (
      typeof setAutoResponse !== "function" ||
      typeof pairConstructor !== "function"
    ) {
      return;
    }
    setAutoResponse.call(
      this.doState,
      new pairConstructor("ping", "pong") as WebSocketRequestResponsePair,
    );
  }

  webSocketMessage(_socket: WebSocket, _message: string | ArrayBuffer): void {
    // The realtime channel is server-to-client only. Handling the event is
    // intentionally a no-op so client messages cannot keep the object awake.
  }

  webSocketClose(
    socket: WebSocket,
    code: number,
    reason: string,
    _wasClean: boolean,
  ): void {
    this.emitWebSocketLifecycle(
      "do.websocket.closed",
      this.webSocketConnectedAt(socket),
      { code },
    );
    // The project's compatibility date predates the runtime's automatic
    // Close-frame reply. Complete the handshake explicitly so an otherwise
    // clean peer close is not surfaced as an abnormal 1006 close.
    try {
      socket.close(websocketCloseCode(code), reason);
    } catch {
      // The runtime may already have closed the socket by the time the
      // hibernation callback is delivered, or the reason may exceed the
      // WebSocket close-frame limit. Try the runtime's default normal close.
      try {
        socket.close();
      } catch {
        // no-op
      }
    }
  }

  webSocketError(socket: WebSocket, _error: unknown): void {
    this.emitWebSocketLifecycle(
      "do.websocket.error",
      this.webSocketConnectedAt(socket),
    );
    try {
      socket.close();
    } catch {
      // no-op
    }
  }

  private webSocketConnectedAt(socket: WebSocket): number {
    try {
      const attachment =
        socket.deserializeAttachment() as Partial<WebSocketAttachment> | null;
      if (
        attachment?.version === WEBSOCKET_ATTACHMENT_VERSION &&
        typeof attachment.connectedAtMs === "number" &&
        Number.isFinite(attachment.connectedAtMs)
      ) {
        return attachment.connectedAtMs;
      }
    } catch {
      // Older connections may not have an attachment. Use a zero-duration
      // fallback rather than making lifecycle logging break close handling.
    }
    return Date.now();
  }

  private emitWebSocketLifecycle(
    event: "do.websocket.closed" | "do.websocket.error",
    connectedAt: number,
    data?: { code: number },
  ): void {
    const logger = createInvocationLogger({ source: "do", trigger: "request" });
    logger.setRequest({
      route: "/ws",
      method: "WEBSOCKET",
      status: event === "do.websocket.error" ? 500 : 101,
      outcome: event === "do.websocket.error" ? "error" : "ok",
    });
    logger.setPerformance({
      webSocketDurationMs: Math.max(0, Math.round(Date.now() - connectedAt)),
    });
    if (event === "do.websocket.error") {
      logger.error(event);
    } else {
      logger.info(event, data);
    }
    logger.emit();
  }

  private async handleSnapshot(
    url: URL,
    logger: InvocationLogger,
  ): Promise<Response> {
    const { fromMs, toMs, limit } = snapshotQueryParams(url);
    const cutoffMs = Date.now() - ACTIVE_NOW_WINDOW_MS;
    const events = await logger.measure(
      "do.snapshot.realtime_events",
      async () =>
        readRecentRealtimeEvents(
          {
            sqlAll: <T>(query: string, ...bindings: SqlBinding[]) =>
              this.sql.measuredSqlAll<T>(logger, query, ...bindings),
          },
          fromMs,
          toMs,
          limit,
        ),
    );
    const visits = await logger.measure(
      "do.snapshot.realtime_visits",
      async () =>
        readActiveRealtimeVisits(
          {
            sqlAll: <T>(query: string, ...bindings: SqlBinding[]) =>
              this.sql.measuredSqlAll<T>(logger, query, ...bindings),
          },
          cutoffMs,
        ),
    );
    const activeNow = new Set(
      visits
        .map((visit) => visit.visitorId)
        .filter((visitorId) => visitorId !== null && visitorId !== undefined),
    ).size;

    return jsonResponse({
      ok: true,
      buffered: 0,
      activeNow,
      events,
      visits,
    });
  }

  private async handleActive(logger: InvocationLogger): Promise<Response> {
    const now = Date.now();
    const cutoffMs = now - ACTIVE_NOW_WINDOW_MS;
    const cutoffBucket = Math.floor(cutoffMs / 1000);
    const cached = this.activeNowCache;
    const activeNow =
      cached && cached.cutoffBucket === cutoffBucket && now < cached.expiresAtMs
        ? cached.activeNow
        : await logger.measure("do.active.visits", async () => {
            const value = readActiveRealtimeVisitorCount(
              {
                sqlAll: <T>(query: string, ...bindings: SqlBinding[]) =>
                  this.sql.measuredSqlAll<T>(logger, query, ...bindings),
              },
              cutoffMs,
            );
            this.activeNowCache = {
              cutoffBucket,
              expiresAtMs: now + 1_000,
              activeNow: value,
            };
            return value;
          });

    return jsonResponse({ ok: true, activeNow });
  }

  private async handleDiagnostic(logger: InvocationLogger): Promise<Response> {
    return logger.measure("do.diagnostic", () =>
      handleIngestDiagnostic({
        sqlAll: <T>(query: string, ...bindings: SqlBinding[]) =>
          this.sql.measuredSqlAll<T>(logger, query, ...bindings),
        sqlOne: <T>(query: string, ...bindings: SqlBinding[]) =>
          this.sql.measuredSqlOne<T>(logger, query, ...bindings),
        getAlarm: () => this.getAlarm(logger),
      }),
    );
  }

  private async getAlarm(logger: InvocationLogger): Promise<number | null> {
    logger.increment("doAlarmOperations");
    logger.increment("doAlarmGets");
    return this.doState.storage.getAlarm();
  }

  private async setAlarm(logger: InvocationLogger, at: number): Promise<void> {
    logger.increment("doAlarmOperations");
    logger.increment("doAlarmSets");
    await this.doState.storage.setAlarm(at);
  }

  private async deleteAlarm(logger: InvocationLogger): Promise<void> {
    logger.increment("doAlarmOperations");
    logger.increment("doAlarmDeletes");
    await this.doState.storage.deleteAlarm();
  }

  private bufferStoreContext() {
    const logger = currentInvocationLogger();
    return {
      env: logger ? instrumentEnv(this.doEnv, logger) : this.doEnv,
      sqlAll: <T>(query: string, ...bindings: SqlBinding[]) =>
        this.sql.sqlAll<T>(query, ...bindings),
      sqlOne: <T>(query: string, ...bindings: SqlBinding[]) =>
        this.sql.sqlOne<T>(query, ...bindings),
      sqlRun: (query: string, ...bindings: SqlBinding[]) =>
        this.sqlRun(query, ...bindings),
    };
  }

  private async normalizeRecord(
    envelope: IngestEnvelopePayload,
  ): Promise<NormalizeResult> {
    return normalizeIngestRecord(envelope, {
      env: this.doEnv,
      getVisitContext: this.getVisitContext.bind(this),
      findRecentVisitorSession: this.findRecentVisitorSession.bind(this),
      insertBufferedCustomEvent: this.insertBufferedCustomEvent.bind(this),
    });
  }

  private eventHandlerContext(): IngestEventHandlerContext {
    return {
      doEnv: this.doEnv,
      doState: this.doState,
      sql: this.sql,
      sqlRun: (query, ...bindings) => this.sqlRun(query, ...bindings),
      bufferStoreContext: () => this.bufferStoreContext(),
      getVisitContext: (siteId, visitId) =>
        this.getVisitContext(siteId, visitId),
      readTrafficVisitSnapshot: (siteId, visitId) =>
        this.readTrafficVisitSnapshot(siteId, visitId),
      insertVisit: (record) => this.insertVisit(record),
      insertCustomEvent: (record) => this.insertCustomEvent(record),
      readPersistedVisitRow: (siteId, visitId) =>
        this.readPersistedVisitRow(siteId, visitId),
      insertBufferedVisitRow: (row) => this.insertBufferedVisitRow(row),
      updateOpenVisitActivity: (visitId, eventAt) =>
        this.updateOpenVisitActivity(visitId, eventAt),
      pushRealtimeRecord: (record) => this.pushRealtimeRecord(record),
    };
  }

  private async handlePageview(
    record: NormalizedPageview,
    logger: InvocationLogger,
  ): Promise<void> {
    return handlePageviewEvent(this.eventHandlerContext(), record, logger);
  }

  private async handleLeave(
    record: NormalizedLeave,
    logger: InvocationLogger,
  ): Promise<void> {
    return handleLeaveEvent(this.eventHandlerContext(), record, logger);
  }

  private async handleVisibility(
    record: NormalizedVisibility,
    logger: InvocationLogger,
  ): Promise<void> {
    return handleVisibilityEvent(this.eventHandlerContext(), record, logger);
  }

  private async handleCustomEvent(
    record: NormalizedCustomEvent,
    logger: InvocationLogger,
  ): Promise<void> {
    return handleCustomEventHandler(this.eventHandlerContext(), record, logger);
  }

  private async handleIdentify(
    record: NormalizedIdentify,
    logger: InvocationLogger,
  ): Promise<void> {
    return handleIdentifyEvent(this.eventHandlerContext(), record, logger);
  }

  private async advanceWaitingCustomEvents(
    siteId: string,
    visitId: string,
  ): Promise<void> {
    return advanceWaitingCustomEventsHandler(
      this.eventHandlerContext(),
      siteId,
      visitId,
    );
  }

  private async pushVisibilityRealtimeRecord(
    record: NormalizedVisibility,
  ): Promise<void> {
    return pushVisibilityRealtimeRecordHandler(
      this.eventHandlerContext(),
      record,
    );
  }

  private async getVisitContext(
    siteId: string,
    visitId: string,
  ): Promise<StoredOpenVisit | null> {
    return getVisitContextFromBufferStore(
      this.bufferStoreContext(),
      siteId,
      visitId,
    );
  }

  private async findRecentVisitorSession(input: {
    siteId: string;
    visitorId: string;
    visitId: string;
    startedAt: number;
    sessionWindowMs: number;
    routePreviousHostname?: string;
    routePreviousPathname?: string;
    routePreviousQueryString?: string;
    routePreviousHashFragment?: string;
  }): Promise<RecentVisitorSession | null> {
    return findRecentVisitorSessionInBufferStore(
      this.bufferStoreContext(),
      input,
    );
  }

  private async readPersistedVisitRow(
    siteId: string,
    visitId: string,
  ): Promise<BufferedVisitRow | null> {
    return readPersistedVisitRowFromBufferStore(
      this.bufferStoreContext(),
      siteId,
      visitId,
    );
  }

  private insertBufferedVisitRow(row: BufferedVisitRow): void {
    insertBufferedVisitRowInBufferStore(this.bufferStoreContext(), row);
  }

  private async insertVisit(record: NormalizedPageview): Promise<boolean> {
    return insertVisitInBufferStore(this.bufferStoreContext(), record);
  }

  private async insertCustomEvent(
    record: NormalizedCustomEvent,
  ): Promise<boolean> {
    return insertCustomEventInBufferStore(this.bufferStoreContext(), record);
  }

  private insertBufferedCustomEvent(record: BufferedCustomEventInput): boolean {
    return insertBufferedCustomEventInBufferStore(
      this.bufferStoreContext(),
      record,
    );
  }

  private async updateOpenVisitActivity(
    visitId: string,
    eventAt: number,
  ): Promise<void> {
    return updateOpenVisitActivityInBufferStore(
      this.bufferStoreContext(),
      visitId,
      eventAt,
    );
  }

  private async pushRealtimeRecord(
    record: RealtimeSnapshotRecord,
  ): Promise<void> {
    await pushRealtimeRecordToSockets(
      getDurableObjectWebSockets(this.doState),
      record,
    );
  }

  private async reconcileAlarm(
    logger: InvocationLogger,
    afterMaintenance = false,
    alarmInfo?: { retryCount?: number; isRetry?: boolean },
    retryOnFailure = false,
  ): Promise<void> {
    const now = Date.now();
    const cleanupDueAt =
      this.visitCleanupDueAt === undefined
        ? (this.visitCleanupDueAt = readVisitCleanupDueAt(this.sql))
        : this.visitCleanupDueAt;
    const nextDue = getEarliestDueWork(
      {
        sqlOne: <T>(query: string, ...bindings: SqlBinding[]) =>
          this.sql.sqlOne<T>(query, ...bindings),
      },
      cleanupDueAt,
    );
    const current = await this.getAlarm(logger);

    if (nextDue.nextDueAt === null) {
      if (current !== null) {
        await this.deleteAlarm(logger);
        logger.info("do.alarm.reconciled", {
          action: "deleted",
          previousAlarmAt: current,
          targetAlarmAt: null,
          nextDueAt: null,
          nextDueKind: null,
          nextDueEntity: null,
          afterMaintenance,
          isOverdueRetry: false,
          retryCount: alarmInfo?.retryCount ?? 0,
          isRetry: Boolean(alarmInfo?.isRetry),
        });
      }
      return;
    }

    const isOverdue = nextDue.nextDueAt <= now;
    const retryAt = now + D1_FLUSH_INTERVAL_MS;
    // A previously scheduled Alarm can remain in storage after its delivery
    // was stranded. Reconcile requests are the recovery path for those DOs,
    // so move a sufficiently old due Alarm back to "now". Keep a short grace
    // period after repairing it to avoid turning every ingest request into
    // another Alarm write while the platform is dispatching the Alarm.
    const isOverdueAlarmRepair =
      current !== null && current <= now - D1_FLUSH_INTERVAL_MS;
    // When maintenance already scheduled a near-term follow-up/retry alarm
    // within D1_FLUSH_INTERVAL_MS, incoming requests must keep it instead of
    // pulling it back to `now` (or an earlier coalesced item) and turning
    // every ingest into an alarm.
    const hasPendingNearAlarm =
      !afterMaintenance &&
      !retryOnFailure &&
      current !== null &&
      current > now &&
      current <= retryAt;
    const target = retryOnFailure
      ? isOverdue
        ? retryAt
        : Math.min(nextDue.nextDueAt, retryAt)
      : afterMaintenance
        ? Math.max(nextDue.nextDueAt, retryAt)
        : hasPendingNearAlarm
          ? current
          : isOverdue
            ? now
            : nextDue.nextDueAt;
    const isOverdueRetry = isOverdue && afterMaintenance;

    if (current === null) {
      await this.setAlarm(logger, target);
      logger.info("do.alarm.reconciled", {
        action: "set",
        previousAlarmAt: null,
        targetAlarmAt: target,
        nextDueAt: nextDue.nextDueAt,
        nextDueKind: nextDue.reason,
        nextDueEntity: nextDue.entity,
        afterMaintenance,
        isOverdueRetry,
        retryOnFailure,
        retryCount: alarmInfo?.retryCount ?? 0,
        isRetry: Boolean(alarmInfo?.isRetry),
      });
      return;
    }

    if (
      current > target ||
      ((afterMaintenance || retryOnFailure) && current <= now) ||
      isOverdueAlarmRepair
    ) {
      await this.setAlarm(logger, target);
      logger.info("do.alarm.reconciled", {
        action: "set",
        previousAlarmAt: current,
        targetAlarmAt: target,
        nextDueAt: nextDue.nextDueAt,
        nextDueKind: nextDue.reason,
        nextDueEntity: nextDue.entity,
        afterMaintenance,
        isOverdueRetry,
        retryOnFailure,
        isOverdueAlarmRepair,
        retryCount: alarmInfo?.retryCount ?? 0,
        isRetry: Boolean(alarmInfo?.isRetry),
      });
      return;
    }

    logger.info("do.alarm.reconciled", {
      action: "kept",
      previousAlarmAt: current,
      targetAlarmAt: target,
      nextDueAt: nextDue.nextDueAt,
      nextDueKind: nextDue.reason,
      nextDueEntity: nextDue.entity,
      afterMaintenance,
      isOverdueRetry,
      retryOnFailure,
      isOverdueAlarmRepair,
      retryCount: alarmInfo?.retryCount ?? 0,
      isRetry: Boolean(alarmInfo?.isRetry),
    });
  }

  private async pushInitialSnapshotToSocket(
    socket: WebSocket,
    logger: InvocationLogger,
  ): Promise<boolean> {
    return pushInitialRealtimeSnapshot(
      {
        sqlAll: <T>(query: string, ...bindings: SqlBinding[]) =>
          this.sql.measuredSqlAll<T>(logger, query, ...bindings),
      },
      socket,
    );
  }

  private flushStoreContext(logger: InvocationLogger) {
    const env = instrumentEnv(this.doEnv, logger);
    return {
      env,
      dictionaryIds: this.dictionaryIds,
      sitePks: this.sitePks,
      sqlAll: <T>(query: string, ...bindings: SqlBinding[]) =>
        this.sql.measuredSqlAll<T>(logger, query, ...bindings),
      sqlOne: <T>(query: string, ...bindings: SqlBinding[]) =>
        this.sql.measuredSqlOne<T>(logger, query, ...bindings),
      sqlRun: (query: string, ...bindings: SqlBinding[]) =>
        this.sql.measuredSqlRun(logger, query, ...bindings),
      getVisitCleanupDueAt: () => this.visitCleanupDueAt,
      setVisitCleanupDueAt: (dueAt: number | null) => {
        this.visitCleanupDueAt = dueAt;
      },
      readPersistedVisitRow: this.readPersistedVisitRow.bind(this),
      insertBufferedVisitRow: this.insertBufferedVisitRow.bind(this),
      hasOpenVisitsForVisitor: (siteId: string, visitorId: string) =>
        hasOpenVisitsForVisitor(this.sql, siteId, visitorId),
      pushRealtimeRecord: this.pushRealtimeRecord.bind(this),
      writeTrafficVisitFinalizedFact: (
        input: Parameters<typeof writeTrafficVisitFinalizedFact>[1],
      ) => writeTrafficVisitFinalizedFact(this.doEnv, input, logger),
      writeTrafficSessionEndedFact: (
        input: Parameters<typeof writeTrafficSessionEndedFact>[1],
      ) => writeTrafficSessionEndedFact(this.doEnv, input, logger),
      observability: logger,
    };
  }

  private async flushPendingToD1(
    logger: InvocationLogger,
    force = false,
  ): Promise<void> {
    return flushPendingToD1InFlushStore(this.flushStoreContext(logger), force);
  }

  private async cleanupBufferedRows(logger: InvocationLogger): Promise<void> {
    return cleanupBufferedRowsInFlushStore(this.flushStoreContext(logger));
  }

  private async flushTimeouts(logger: InvocationLogger): Promise<void> {
    return flushTimeoutsInFlushStore(this.flushStoreContext(logger));
  }

  private async runMaintenance(
    logger: InvocationLogger,
    forceFlush = false,
  ): Promise<void> {
    this.activeNowCache = null;
    await logger.measure("do.flush_timeouts", () => this.flushTimeouts(logger));
    await logger.measure("do.flush_pending", () =>
      this.flushPendingToD1(logger, forceFlush),
    );
    await logger.measure("do.cleanup", () => this.cleanupBufferedRows(logger));
  }
}
