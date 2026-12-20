import { createDatabaseRuntime } from "@/lib/db";
import {
  type TrafficVisitSnapshot,
  writeEventAnalyticsPoint,
  writeTrafficPageviewFact,
  writeTrafficVisitFinalizedFact,
} from "@/lib/edge/analytics-engine/index";
import { instrumentEnv } from "@/lib/edge/observability/bindings";
import type { InvocationLogger } from "@/lib/edge/observability/logger";
import { SITE_PK_FROM_SITE_ID_SQL } from "@/lib/edge/sites/identity-sql";
import type {
  Env,
  NormalizedCustomEvent,
  NormalizedIdentify,
  NormalizedLeave,
  NormalizedPageview,
  NormalizedVisibility,
  TrackerPerformancePayload,
} from "@/lib/edge/types";
import { resolveSessionWindowMinutes } from "@/lib/edge/utils";

import {
  attachPerformanceToVisit as attachPerformanceToVisitInBufferStore,
  type BufferStoreContext,
} from "./buffer-store";
import {
  D1_FLUSH_INTERVAL_MS,
  HIDDEN_LEAVE_GRACE_MS,
  VISIT_TIMEOUT_MS,
  WS_PRESENCE_LEAVE_EVENT,
} from "./constants";
import type { RealtimeSnapshotRecord } from "./normalize";
import { pageviewTrafficSnapshot } from "./pageview-snapshot";
import { advanceAnalyticsSession } from "./session-state";
import type { SqlBinding } from "./sql";
import type { IngestSqlAccess } from "./sql-access";
import { toUnixSeconds } from "./time";
import type { BufferedVisitRow, StoredOpenVisit } from "./types";
import { hasOpenVisitsForVisitor } from "./visit-cleanup-query";
import { getDurableObjectWebSockets } from "./websocket-support";

export interface IngestEventHandlerContext {
  readonly doEnv: Env;
  readonly doState: DurableObjectState;
  readonly sql: IngestSqlAccess;
  sqlRun(query: string, ...bindings: SqlBinding[]): number;
  bufferStoreContext(): BufferStoreContext;
  getVisitContext(
    siteId: string,
    visitId: string,
  ): Promise<StoredOpenVisit | null>;
  readTrafficVisitSnapshot(
    siteId: string,
    visitId: string,
  ): TrafficVisitSnapshot | null;
  insertVisit(record: NormalizedPageview): Promise<boolean>;
  insertCustomEvent(record: NormalizedCustomEvent): Promise<boolean>;
  readPersistedVisitRow(
    siteId: string,
    visitId: string,
  ): Promise<BufferedVisitRow | null>;
  insertBufferedVisitRow(row: BufferedVisitRow): void;
  updateOpenVisitActivity(visitId: string, eventAt: number): Promise<void>;
  pushRealtimeRecord(record: RealtimeSnapshotRecord): Promise<void>;
}

export async function handlePageview(
  ctx: IngestEventHandlerContext,
  record: NormalizedPageview,
  logger: InvocationLogger,
): Promise<void> {
  const now = toUnixSeconds(record.receivedAt);
  const previousVisit =
    record.previousVisitId && record.previousVisitStartedAt !== null
      ? ctx.readTrafficVisitSnapshot(record.siteId, record.previousVisitId)
      : null;

  if (record.previousVisitId && record.previousVisitStartedAt !== null) {
    const flushDueAt = record.receivedAt + D1_FLUSH_INTERVAL_MS;
    const durationMs = Math.max(
      0,
      record.startedAt - record.previousVisitStartedAt,
    );
    const closedPrevious = ctx.sqlRun(
      `
        UPDATE buffered_visits
        SET status = 'complete',
            last_activity_at = ?,
            hidden_at = NULL,
            ended_at = ?,
            finalized_at = ?,
            duration_ms = ?,
            duration_source = 'server',
            dirty = 1,
            buffer_revision = buffer_revision + 1,
            flush_due_at = CASE
              WHEN dirty = 0 OR flush_due_at IS NULL OR flush_due_at > ? THEN ?
              ELSE flush_due_at
            END,
            next_due_at = CASE
              WHEN dirty = 0 OR flush_due_at IS NULL OR flush_due_at > ? THEN ?
              ELSE flush_due_at
            END,
            updated_at = ?
        WHERE visit_id = ? AND site_id = ? AND status IN ('open', 'hidden_pending')
      `,
      record.startedAt,
      record.startedAt,
      record.startedAt,
      durationMs,
      flushDueAt,
      flushDueAt,
      flushDueAt,
      flushDueAt,
      now,
      record.previousVisitId,
      record.siteId,
    );
    if (closedPrevious > 0) {
      writeTrafficVisitFinalizedFact(
        ctx.doEnv,
        {
          visit:
            previousVisit ??
            pageviewTrafficSnapshot(
              record,
              record.previousVisitId,
              record.previousVisitStartedAt,
            ),
          receivedAt: record.receivedAt,
          endedAt: record.startedAt,
          durationMs,
          durationSource: "server",
          exitReason: "route_change",
        },
        logger,
      );
      logger.info("do.ingest.previous_visit_closed");
    }
  }

  const inserted = await ctx.insertVisit(record);
  if (!inserted) {
    logger.info("do.ingest.pageview_duplicate");
    return;
  }
  logger.info("do.ingest.pageview_buffered");
  let sessionPageIndex = 1;
  try {
    const sessionState = advanceAnalyticsSession(ctx.bufferStoreContext(), {
      siteId: record.siteId,
      sessionId: record.sessionId,
      visitorId: record.visitorId,
      startedAt: record.startedAt,
      pathname: record.pathname,
      visitId: record.visitId,
      sessionWindowMs: resolveSessionWindowMinutes(ctx.doEnv) * 60 * 1000,
    });
    sessionPageIndex = sessionState.pageCount;
  } catch {
    logger.warn("do.ingest.session_state_failed");
  }
  writeTrafficPageviewFact(
    ctx.doEnv,
    { record, sessionPageIndex, sessionViewCount: sessionPageIndex },
    logger,
  );
  await advanceWaitingCustomEvents(ctx, record.siteId, record.visitId);
  await ctx.pushRealtimeRecord({
    id: record.visitId,
    eventType: "visit",
    eventKind: "pageview",
    eventAt: record.startedAt,
    siteId: record.siteId,
    traceId: record.traceId,
    receivedAt: record.receivedAt,
    visitId: record.visitId,
    sessionId: record.sessionId,
    startedAt: record.startedAt,
    previousVisitId: record.previousVisitId,
    previousVisitStartedAt: record.previousVisitStartedAt,
    pathname: record.pathname,
    queryString: record.queryString,
    hash: record.hashFragment,
    title: record.title,
    hostname: record.hostname,
    referrerUrl: record.referrerUrl,
    referrerHost: record.referrerHost,
    utmSource: record.utmSource,
    utmMedium: record.utmMedium,
    utmCampaign: record.utmCampaign,
    utmTerm: record.utmTerm,
    utmContent: record.utmContent,
    visitorId: record.visitorId,
    userId: record.userId,
    userName: record.userName,
    isEU: record.isEU,
    country: record.country,
    region: record.region,
    regionCode: record.regionCode,
    city: record.city,
    continent: record.continent,
    postalCode: record.postalCode,
    metroCode: record.metroCode,
    timezone: record.timezone,
    organization: record.asOrganization,
    uaRaw: record.uaRaw,
    browser: record.browser,
    browserVersion: record.browserVersion,
    os: record.os,
    osVersion: record.osVersion,
    deviceType: record.deviceType,
    screenWidth: record.screenWidth,
    screenHeight: record.screenHeight,
    language: record.language,
    status: "open",
    visibilityState: "visible",
    latitude: record.latitude,
    longitude: record.longitude,
  });
  await pushBufferedCustomEventsForVisit(ctx, record, logger);
}

export async function advanceWaitingCustomEvents(
  ctx: IngestEventHandlerContext,
  siteId: string,
  visitId: string,
): Promise<void> {
  const visit = ctx.sql.sqlOne<{ flushDueAt: number | null }>(
    `
      SELECT flush_due_at AS flushDueAt
      FROM buffered_visits
      WHERE site_id = ? AND visit_id = ?
      LIMIT 1
    `,
    siteId,
    visitId,
  );
  if (!visit || visit.flushDueAt === null) return;

  ctx.sqlRun(
    `
      UPDATE buffered_custom_events
      SET flush_due_at = CASE
            WHEN flush_due_at IS NULL OR flush_due_at > ? THEN ?
            ELSE flush_due_at
          END,
          next_due_at = CASE
            WHEN next_due_at IS NULL OR next_due_at > ? THEN ?
            ELSE next_due_at
          END,
          flush_attempts = 0,
          last_flush_error = NULL
      WHERE site_id = ?
        AND visit_id = ?
        AND dirty = 1
        AND last_flush_error = 'waiting_for_visit'
    `,
    visit.flushDueAt,
    visit.flushDueAt,
    visit.flushDueAt,
    visit.flushDueAt,
    siteId,
    visitId,
  );
}

export async function pushBufferedCustomEventsForVisit(
  ctx: IngestEventHandlerContext,
  record: NormalizedPageview,
  logger?: InvocationLogger,
): Promise<void> {
  const pendingEvents = ctx.sql.sqlAll<{
    eventId: string;
    eventAt: number;
    receivedAt: number;
    sequence: number;
    eventName: string;
    eventDataJson: string;
    userId: string;
  }>(
    `
      SELECT
        event_id AS eventId,
        occurred_at AS eventAt,
        received_at AS receivedAt,
        sequence,
        event_name AS eventName,
        event_data_json AS eventDataJson,
        user_id AS userId
      FROM buffered_custom_events
      WHERE site_id = ? AND visit_id = ?
      ORDER BY occurred_at ASC, created_at ASC
    `,
    record.siteId,
    record.visitId,
  );

  for (const pending of pendingEvents) {
    writeEventAnalyticsPoint(
      ctx.doEnv,
      {
        ...record,
        kind: "custom_event",
        eventId: pending.eventId,
        sequence: pending.sequence,
        receivedAt: pending.receivedAt,
        eventAt: pending.eventAt,
        eventName: pending.eventName,
        eventDataJson: pending.eventDataJson,
        userId: pending.userId || record.userId,
      },
      logger,
    );
    if (getDurableObjectWebSockets(ctx.doState).length === 0) continue;
    await ctx.pushRealtimeRecord({
      id: pending.eventId,
      eventType: pending.eventName,
      eventKind: "custom_event",
      eventAt: pending.eventAt,
      siteId: record.siteId,
      traceId: record.traceId,
      receivedAt: pending.receivedAt,
      sequence: pending.sequence,
      eventId: pending.eventId,
      eventName: pending.eventName,
      eventDataJson: pending.eventDataJson,
      visitId: record.visitId,
      sessionId: record.sessionId,
      startedAt: record.startedAt,
      pathname: record.pathname,
      queryString: record.queryString,
      hash: record.hashFragment,
      title: record.title,
      hostname: record.hostname,
      referrerUrl: record.referrerUrl,
      referrerHost: record.referrerHost,
      utmSource: record.utmSource,
      utmMedium: record.utmMedium,
      utmCampaign: record.utmCampaign,
      utmTerm: record.utmTerm,
      utmContent: record.utmContent,
      visitorId: record.visitorId,
      userId: pending.userId || record.userId,
      userName: record.userName,
      isEU: record.isEU,
      country: record.country,
      region: record.region,
      regionCode: record.regionCode,
      city: record.city,
      continent: record.continent,
      postalCode: record.postalCode,
      metroCode: record.metroCode,
      timezone: record.timezone,
      organization: record.asOrganization,
      uaRaw: record.uaRaw,
      browser: record.browser,
      browserVersion: record.browserVersion,
      os: record.os,
      osVersion: record.osVersion,
      deviceType: record.deviceType,
      screenWidth: record.screenWidth,
      screenHeight: record.screenHeight,
      language: record.language,
      status: "open",
      visibilityState: "visible",
      latitude: record.latitude,
      longitude: record.longitude,
    });
  }
}

export async function handleLeave(
  ctx: IngestEventHandlerContext,
  record: NormalizedLeave,
  logger: InvocationLogger,
): Promise<void> {
  const visit = ctx.sql.sqlOne<{
    visitId: string;
    startedAt: number;
    visitorId: string;
    siteId: string;
    sessionId: string;
    pathname: string;
    queryString: string;
    hash: string;
    title: string;
    hostname: string;
    referrerUrl: string;
    referrerHost: string;
    utmSource: string;
    utmMedium: string;
    utmCampaign: string;
    utmTerm: string;
    utmContent: string;
    userId: string;
    userName: string;
    isEU: number;
    country: string;
    region: string;
    regionCode: string;
    city: string;
    continent: string;
    postalCode: string;
    metroCode: string;
    timezone: string;
    organization: string;
    uaRaw: string;
    browser: string;
    browserVersion: string;
    os: string;
    osVersion: string;
    deviceType: string;
    language: string;
    screenWidth: number | null;
    screenHeight: number | null;
    endedAt: number | null;
    finalizedAt: number | null;
    durationMs: number | null;
    durationSource: string;
    exitReason: string;
    screenSize: string;
    latitude: number | null;
    longitude: number | null;
    perfTtfbMs: number | null;
    perfFcpMs: number | null;
    perfLcpMs: number | null;
    perfCls: number | null;
    perfInpMs: number | null;
    status: string;
    hiddenAt: number | null;
  }>(
    `
      SELECT visit_id AS visitId, started_at AS startedAt, visitor_id AS visitorId, site_id AS siteId,
             session_id AS sessionId, pathname, query_string AS queryString,
             hash_fragment AS hash, title, hostname,
             referrer_url AS referrerUrl, referrer_host AS referrerHost,
             utm_source AS utmSource, utm_medium AS utmMedium,
             utm_campaign AS utmCampaign, utm_term AS utmTerm,
             utm_content AS utmContent,
             user_id AS userId, user_name AS userName, is_eu AS isEU,
             country, region, region_code AS regionCode, city, continent, timezone,
             postal_code AS postalCode, metro_code AS metroCode,
             as_organization AS organization, ua_raw AS uaRaw,
             browser, browser_version AS browserVersion, os, os_version AS osVersion,
             device_type AS deviceType, language,
             screen_width AS screenWidth, screen_height AS screenHeight,
             CASE
               WHEN screen_width IS NOT NULL AND screen_height IS NOT NULL
                 THEN CAST(screen_width AS TEXT) || 'x' || CAST(screen_height AS TEXT)
               ELSE ''
             END AS screenSize,
             latitude, longitude, ended_at AS endedAt, finalized_at AS finalizedAt,
             duration_ms AS durationMs, duration_source AS durationSource,
             exit_reason AS exitReason,
             perf_ttfb_ms AS perfTtfbMs, perf_fcp_ms AS perfFcpMs,
             perf_lcp_ms AS perfLcpMs, perf_cls AS perfCls,
             perf_inp_ms AS perfInpMs,
             status, hidden_at AS hiddenAt
      FROM buffered_visits
      WHERE site_id = ? AND visit_id = ? AND status IN ('open', 'hidden_pending')
      LIMIT 1
    `,
    record.siteId,
    record.visitId,
  );

  let closedVisit = false;
  let closedLeaveAt = record.leaveAt;
  let closedDurationMs: number | null = null;
  let closedDurationSource = "";
  let closedExitReason = "";
  const inlinePerf =
    visit && record.performance && record.performanceVisitId === visit.visitId
      ? record.performance
      : null;
  if (visit) {
    const reportedLeaveAt = Math.max(record.leaveAt, visit.startedAt);
    const hiddenAt =
      typeof visit.hiddenAt === "number"
        ? Math.max(visit.hiddenAt, visit.startedAt)
        : null;
    const useHiddenFallback =
      hiddenAt !== null && reportedLeaveAt - hiddenAt > HIDDEN_LEAVE_GRACE_MS;
    const leaveAt = useHiddenFallback ? hiddenAt : reportedLeaveAt;
    closedLeaveAt = leaveAt;
    const durationMs = Math.max(0, leaveAt - visit.startedAt);
    const durationSource = useHiddenFallback ? "hidden" : "server";
    const exitReason = useHiddenFallback
      ? "hidden_timeout"
      : record.exitReason || "pagehide";
    const flushDueAt = record.receivedAt + D1_FLUSH_INTERVAL_MS;
    closedDurationMs = durationMs;
    closedDurationSource = durationSource;
    closedExitReason = exitReason;

    const rowsWritten = ctx.sqlRun(
      `
        UPDATE buffered_visits
        SET status = 'complete',
            last_activity_at = ?,
            hidden_at = NULL,
            ended_at = ?,
            finalized_at = ?,
            duration_ms = ?,
            duration_source = ?,
            exit_reason = ?,
            perf_ttfb_ms = CASE WHEN ? = 1 THEN ? ELSE perf_ttfb_ms END,
            perf_fcp_ms = CASE WHEN ? = 1 THEN ? ELSE perf_fcp_ms END,
            perf_lcp_ms = CASE WHEN ? = 1 THEN ? ELSE perf_lcp_ms END,
            perf_cls = CASE WHEN ? = 1 THEN ? ELSE perf_cls END,
            perf_inp_ms = CASE WHEN ? = 1 THEN ? ELSE perf_inp_ms END,
            dirty = 1,
            buffer_revision = buffer_revision + 1,
            flush_due_at = CASE
              WHEN dirty = 0 OR flush_due_at IS NULL OR flush_due_at > ? THEN ?
              ELSE flush_due_at
            END,
            next_due_at = CASE
              WHEN dirty = 0 OR flush_due_at IS NULL OR flush_due_at > ? THEN ?
              ELSE flush_due_at
            END,
            updated_at = ?
        WHERE visit_id = ? AND site_id = ? AND status IN ('open', 'hidden_pending')
      `,
      leaveAt,
      leaveAt,
      leaveAt,
      durationMs,
      durationSource,
      exitReason,
      inlinePerf ? 1 : 0,
      inlinePerf?.ttfb ?? null,
      inlinePerf ? 1 : 0,
      inlinePerf?.fcp ?? null,
      inlinePerf ? 1 : 0,
      inlinePerf?.lcp ?? null,
      inlinePerf ? 1 : 0,
      inlinePerf?.cls ?? null,
      inlinePerf ? 1 : 0,
      inlinePerf?.inp ?? null,
      flushDueAt,
      flushDueAt,
      flushDueAt,
      flushDueAt,
      toUnixSeconds(record.receivedAt),
      visit.visitId,
      record.siteId,
    );
    closedVisit = rowsWritten > 0;
    logger.info(
      closedVisit ? "do.ingest.leave_closed" : "do.ingest.leave_race_lost",
    );
  }

  if (
    record.performance &&
    !(closedVisit && visit && record.performanceVisitId === visit.visitId)
  ) {
    await attachPerformanceToVisit(
      ctx,
      record.siteId,
      record.performanceVisitId,
      record.performance,
      record.receivedAt,
    );
  }

  if (!visit || !closedVisit) {
    logger.info("do.ingest.leave_ignored");
    return;
  }

  writeTrafficVisitFinalizedFact(
    ctx.doEnv,
    {
      visit: {
        siteId: visit.siteId,
        visitId: visit.visitId,
        visitorId: visit.visitorId,
        sessionId: visit.sessionId,
        startedAt: visit.startedAt,
        pathname: visit.pathname,
        queryString: visit.queryString,
        hashFragment: visit.hash,
        title: visit.title,
        hostname: visit.hostname,
        referrerUrl: visit.referrerUrl,
        referrerHost: visit.referrerHost,
        utmSource: visit.utmSource,
        utmMedium: visit.utmMedium,
        utmCampaign: visit.utmCampaign,
        utmTerm: visit.utmTerm,
        utmContent: visit.utmContent,
        region: visit.region,
        city: visit.city,
        continent: visit.continent,
        country: visit.country,
        regionCode: visit.regionCode,
        postalCode: visit.postalCode,
        metroCode: visit.metroCode,
        timezone: visit.timezone,
        asOrganization: visit.organization,
        browser: visit.browser,
        browserVersion: visit.browserVersion,
        os: visit.os,
        osVersion: visit.osVersion,
        deviceType: visit.deviceType,
        language: visit.language,
        latitude: visit.latitude,
        longitude: visit.longitude,
        screenWidth: visit.screenWidth,
        screenHeight: visit.screenHeight,
        perfTtfbMs: inlinePerf?.ttfb ?? visit.perfTtfbMs,
        perfFcpMs: inlinePerf?.fcp ?? visit.perfFcpMs,
        perfLcpMs: inlinePerf?.lcp ?? visit.perfLcpMs,
        perfCls: inlinePerf?.cls ?? visit.perfCls,
        perfInpMs: inlinePerf?.inp ?? visit.perfInpMs,
      },
      receivedAt: record.receivedAt,
      endedAt: closedLeaveAt,
      durationMs: closedDurationMs,
      durationSource: closedDurationSource,
      exitReason: closedExitReason,
    },
    logger,
  );

  if (!hasOpenVisitsForVisitor(ctx.sql, visit.siteId, visit.visitorId)) {
    await ctx.pushRealtimeRecord({
      id: `leave:${visit.visitId}`,
      eventType: WS_PRESENCE_LEAVE_EVENT,
      eventKind: "leave",
      eventAt: closedLeaveAt,
      siteId: visit.siteId,
      receivedAt: record.receivedAt,
      visitId: visit.visitId,
      sessionId: visit.sessionId,
      startedAt: visit.startedAt,
      pathname: visit.pathname,
      queryString: visit.queryString,
      hash: visit.hash,
      title: visit.title,
      hostname: visit.hostname,
      referrerUrl: visit.referrerUrl,
      referrerHost: visit.referrerHost,
      utmSource: visit.utmSource,
      utmMedium: visit.utmMedium,
      utmCampaign: visit.utmCampaign,
      utmTerm: visit.utmTerm,
      utmContent: visit.utmContent,
      visitorId: visit.visitorId,
      userId: visit.userId,
      userName: visit.userName,
      isEU: visit.isEU,
      country: visit.country,
      region: visit.region,
      regionCode: visit.regionCode,
      city: visit.city,
      continent: visit.continent,
      postalCode: visit.postalCode,
      metroCode: visit.metroCode,
      timezone: visit.timezone,
      organization: visit.organization,
      uaRaw: visit.uaRaw,
      browser: visit.browser,
      browserVersion: visit.browserVersion,
      os: visit.os,
      osVersion: visit.osVersion,
      deviceType: visit.deviceType,
      language: visit.language,
      screenWidth: visit.screenWidth,
      screenHeight: visit.screenHeight,
      status: "complete",
      hiddenAt: null,
      endedAt: closedLeaveAt,
      finalizedAt: closedLeaveAt,
      durationMs: closedDurationMs,
      durationSource: closedDurationSource,
      exitReason: closedExitReason,
      leaveAt: closedLeaveAt,
      performanceVisitId: record.performanceVisitId,
      performance: record.performance,
      latitude: visit.latitude,
      longitude: visit.longitude,
    });
  }
}

export async function handleVisibility(
  ctx: IngestEventHandlerContext,
  record: NormalizedVisibility,
  logger: InvocationLogger,
): Promise<void> {
  const updatedAt = toUnixSeconds(record.receivedAt);
  const flushDueAt = record.receivedAt + D1_FLUSH_INTERVAL_MS;
  if (record.visibilityState === "hidden") {
    let rowsWritten = ctx.sqlRun(
      `
        UPDATE buffered_visits
        SET status = 'hidden_pending',
            hidden_at = ?,
            last_activity_at = CASE WHEN last_activity_at > ? THEN last_activity_at ELSE ? END,
            dirty = 1,
            buffer_revision = buffer_revision + 1,
            flush_due_at = CASE
              WHEN dirty = 0 OR flush_due_at IS NULL OR flush_due_at > ? THEN ?
              ELSE flush_due_at
            END,
            next_due_at = MIN(
              CASE
                WHEN dirty = 0 OR flush_due_at IS NULL OR flush_due_at > ? THEN ?
                ELSE flush_due_at
              END,
              ?
            ),
            updated_at = ?
        WHERE site_id = ?
          AND visit_id = ?
          AND status = 'open'
      `,
      record.eventAt,
      record.eventAt,
      record.eventAt,
      flushDueAt,
      flushDueAt,
      flushDueAt,
      flushDueAt,
      record.eventAt + HIDDEN_LEAVE_GRACE_MS,
      updatedAt,
      record.siteId,
      record.visitId,
    );
    if (rowsWritten === 0) {
      rowsWritten = ctx.sqlRun(
        `
          UPDATE buffered_visits
          SET hidden_at = COALESCE(hidden_at, ?),
              last_activity_at = CASE WHEN last_activity_at > ? THEN last_activity_at ELSE ? END,
              dirty = 1,
              buffer_revision = buffer_revision + 1,
              flush_due_at = CASE
                WHEN dirty = 0 OR flush_due_at IS NULL OR flush_due_at > ? THEN ?
                ELSE flush_due_at
              END,
              next_due_at = MIN(
                CASE
                  WHEN dirty = 0 OR flush_due_at IS NULL OR flush_due_at > ? THEN ?
                  ELSE flush_due_at
                END,
                COALESCE(hidden_at, ?) + ?
              ),
              updated_at = ?
          WHERE site_id = ?
            AND visit_id = ?
            AND status = 'hidden_pending'
            AND hidden_at IS NULL
            AND last_activity_at <= ?
        `,
        record.eventAt,
        record.eventAt,
        record.eventAt,
        flushDueAt,
        flushDueAt,
        flushDueAt,
        flushDueAt,
        record.eventAt,
        HIDDEN_LEAVE_GRACE_MS,
        updatedAt,
        record.siteId,
        record.visitId,
        record.eventAt,
      );
    }
    logger.info(
      rowsWritten > 0
        ? "do.ingest.visibility_hidden_buffered"
        : "do.ingest.visibility_hidden_ignored",
    );
    if (rowsWritten > 0) {
      await pushVisibilityRealtimeRecord(ctx, record);
    }
    return;
  }

  const rowsWritten = ctx.sqlRun(
    `
      UPDATE buffered_visits
      SET status = 'open',
          hidden_at = NULL,
          last_activity_at = CASE WHEN last_activity_at > ? THEN last_activity_at ELSE ? END,
          dirty = 1,
          buffer_revision = buffer_revision + 1,
          flush_due_at = CASE
            WHEN dirty = 0 OR flush_due_at IS NULL OR flush_due_at > ? THEN ?
            ELSE flush_due_at
          END,
          next_due_at = MIN(
            CASE
              WHEN dirty = 0 OR flush_due_at IS NULL OR flush_due_at > ? THEN ?
              ELSE flush_due_at
            END,
            ?
          ),
          updated_at = ?
      WHERE site_id = ?
        AND visit_id = ?
        AND status = 'hidden_pending'
        AND (hidden_at IS NULL OR ? - hidden_at <= ?)
    `,
    record.eventAt,
    record.eventAt,
    flushDueAt,
    flushDueAt,
    flushDueAt,
    flushDueAt,
    record.eventAt + VISIT_TIMEOUT_MS,
    updatedAt,
    record.siteId,
    record.visitId,
    record.eventAt,
    HIDDEN_LEAVE_GRACE_MS,
  );
  logger.info(
    rowsWritten > 0
      ? "do.ingest.visibility_visible_restored"
      : "do.ingest.visibility_visible_ignored",
  );
  if (rowsWritten > 0) {
    await pushVisibilityRealtimeRecord(ctx, record);
  }
}

export async function pushVisibilityRealtimeRecord(
  ctx: IngestEventHandlerContext,
  record: NormalizedVisibility,
): Promise<void> {
  const visit = await ctx.getVisitContext(record.siteId, record.visitId);
  if (!visit) return;

  await ctx.pushRealtimeRecord({
    id: `visibility:${record.visitId}:${record.eventAt}:${record.visibilityState}`,
    eventType: "visibility",
    eventKind: "visibility",
    eventAt: record.eventAt,
    siteId: record.siteId,
    traceId: record.traceId,
    receivedAt: record.receivedAt,
    visitId: visit.visitId,
    sessionId: visit.sessionId,
    startedAt: visit.startedAt,
    pathname: visit.pathname,
    queryString: visit.queryString,
    hash: visit.hashFragment,
    title: visit.title,
    hostname: visit.hostname,
    referrerUrl: visit.referrerUrl,
    referrerHost: visit.referrerHost,
    utmSource: visit.utmSource,
    utmMedium: visit.utmMedium,
    utmCampaign: visit.utmCampaign,
    utmTerm: visit.utmTerm,
    utmContent: visit.utmContent,
    visitorId: visit.visitorId,
    userId: visit.userId,
    userName: visit.userName,
    isEU: visit.isEU,
    country: visit.country,
    region: visit.region,
    regionCode: visit.regionCode,
    city: visit.city,
    continent: visit.continent,
    postalCode: visit.postalCode,
    metroCode: visit.metroCode,
    timezone: visit.timezone,
    organization: visit.asOrganization,
    uaRaw: visit.uaRaw,
    browser: visit.browser,
    browserVersion: visit.browserVersion,
    os: visit.os,
    osVersion: visit.osVersion,
    deviceType: visit.deviceType,
    screenWidth: visit.screenWidth,
    screenHeight: visit.screenHeight,
    language: visit.language,
    status: record.visibilityState === "hidden" ? "hidden_pending" : "open",
    hiddenAt: record.visibilityState === "hidden" ? record.eventAt : null,
    visibilityState: record.visibilityState,
    latitude: visit.latitude,
    longitude: visit.longitude,
  });
}

export async function attachPerformanceToVisit(
  ctx: IngestEventHandlerContext,
  siteId: string,
  visitId: string,
  performance: TrackerPerformancePayload,
  receivedAt: number,
): Promise<void> {
  return attachPerformanceToVisitInBufferStore(
    ctx.bufferStoreContext(),
    siteId,
    visitId,
    performance,
    receivedAt,
  );
}

export async function handleCustomEvent(
  ctx: IngestEventHandlerContext,
  record: NormalizedCustomEvent,
  logger: InvocationLogger,
): Promise<void> {
  const inserted = await ctx.insertCustomEvent(record);
  if (!inserted) {
    logger.info("do.ingest.custom_event_duplicate");
    return;
  }
  logger.info("do.ingest.custom_event_buffered");
  writeEventAnalyticsPoint(ctx.doEnv, record, logger);
  await ctx.updateOpenVisitActivity(record.visitId, record.eventAt);
  await ctx.pushRealtimeRecord({
    id: record.eventId,
    eventType: record.eventName,
    eventKind: "custom_event",
    eventAt: record.eventAt,
    siteId: record.siteId,
    traceId: record.traceId,
    receivedAt: record.receivedAt,
    sequence: record.sequence,
    eventId: record.eventId,
    eventName: record.eventName,
    eventDataJson: record.eventDataJson,
    visitId: record.visitId,
    sessionId: record.sessionId,
    startedAt: record.startedAt,
    pathname: record.pathname,
    queryString: record.queryString,
    hash: record.hashFragment,
    title: record.title,
    hostname: record.hostname,
    referrerUrl: record.referrerUrl,
    referrerHost: record.referrerHost,
    utmSource: record.utmSource,
    utmMedium: record.utmMedium,
    utmCampaign: record.utmCampaign,
    utmTerm: record.utmTerm,
    utmContent: record.utmContent,
    visitorId: record.visitorId,
    userId: record.userId,
    userName: record.userName,
    isEU: record.isEU,
    country: record.country,
    region: record.region,
    regionCode: record.regionCode,
    city: record.city,
    continent: record.continent,
    postalCode: record.postalCode,
    metroCode: record.metroCode,
    timezone: record.timezone,
    organization: record.asOrganization,
    uaRaw: record.uaRaw,
    browser: record.browser,
    browserVersion: record.browserVersion,
    os: record.os,
    osVersion: record.osVersion,
    deviceType: record.deviceType,
    screenWidth: record.screenWidth,
    screenHeight: record.screenHeight,
    language: record.language,
    status: "open",
    visibilityState: "visible",
    latitude: record.latitude,
    longitude: record.longitude,
  });
}

export async function handleIdentify(
  ctx: IngestEventHandlerContext,
  record: NormalizedIdentify,
  logger: InvocationLogger,
): Promise<void> {
  const now = Date.now();
  const updatedAt = toUnixSeconds(now);
  const flushDueAt = now + D1_FLUSH_INTERVAL_MS;
  const localVisit = ctx.sql.sqlOne<{
    sessionId: string | null;
    visitorId: string | null;
  }>(
    `
      SELECT
        session_id AS sessionId,
        visitor_id AS visitorId
      FROM buffered_visits
      WHERE visit_id = ? AND site_id = ?
      LIMIT 1
    `,
    record.visitId,
    record.siteId,
  );
  let serverSessionId = localVisit?.sessionId || "";
  let serverVisitorId = localVisit?.visitorId || "";

  const rowsUpdated = ctx.sqlRun(
    `
      UPDATE buffered_visits
      SET user_id = ?, user_name = ?, dirty = 1,
          buffer_revision = buffer_revision + 1,
          flush_due_at = CASE
            WHEN dirty = 0 OR flush_due_at IS NULL OR flush_due_at > ? THEN ?
            ELSE flush_due_at
          END,
          next_due_at = CASE
            WHEN status = 'open' THEN MIN(
              CASE
                WHEN dirty = 0 OR flush_due_at IS NULL OR flush_due_at > ? THEN ?
                ELSE flush_due_at
              END,
              last_activity_at + ?
            )
            WHEN status = 'hidden_pending' THEN MIN(
              CASE
                WHEN dirty = 0 OR flush_due_at IS NULL OR flush_due_at > ? THEN ?
                ELSE flush_due_at
              END,
              COALESCE(hidden_at, last_activity_at) + ?
            )
            ELSE CASE
              WHEN dirty = 0 OR flush_due_at IS NULL OR flush_due_at > ? THEN ?
              ELSE flush_due_at
            END
          END,
          updated_at = ?
      WHERE visit_id = ?
        AND site_id = ?
        AND (user_id IS NOT ? OR user_name IS NOT ?)
    `,
    record.userId,
    record.userName || "",
    flushDueAt,
    flushDueAt,
    flushDueAt,
    flushDueAt,
    VISIT_TIMEOUT_MS,
    flushDueAt,
    flushDueAt,
    HIDDEN_LEAVE_GRACE_MS,
    flushDueAt,
    flushDueAt,
    updatedAt,
    record.visitId,
    record.siteId,
    record.userId,
    record.userName || "",
  );

  if (rowsUpdated === 0 && !localVisit) {
    const instrumentedEnv = instrumentEnv(ctx.doEnv, logger);
    const persistedVisit = await createDatabaseRuntime(instrumentedEnv.DB)
      .first<{
        sessionId: string;
        visitorId: string;
      }>({
        sql: `
        SELECT
          session_id AS sessionId,
          visitor_id AS visitorId
        FROM visits
        WHERE visit_id = ? AND site_pk = ${SITE_PK_FROM_SITE_ID_SQL}
        LIMIT 1
      `,
        bindings: [record.visitId, record.siteId],
        tag: "ingest.visits.find_persisted_identify",
      })
      .catch(() => null);
    serverSessionId = persistedVisit?.sessionId || "";
    serverVisitorId = persistedVisit?.visitorId || "";
    await createDatabaseRuntime(instrumentedEnv.DB)
      .run({
        sql: `
        UPDATE visits
        SET user_id = ?, user_name = ?
        WHERE visit_id = ? AND site_pk = ${SITE_PK_FROM_SITE_ID_SQL}
      `,
        bindings: [
          record.userId,
          record.userName || null,
          record.visitId,
          record.siteId,
        ],
        tag: "ingest.visits.update_identify",
      })
      .catch((error) => {
        logger.warn("do.ingest.identify_persist_failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
  }
  logger.info(
    localVisit ? "do.ingest.identify_buffered" : "do.ingest.identify_persisted",
  );
  await ctx.pushRealtimeRecord({
    id: `identify:${record.visitId}:${record.receivedAt}`,
    eventType: "identify",
    eventKind: "identify",
    eventAt: record.receivedAt,
    siteId: record.siteId,
    traceId: record.traceId,
    receivedAt: record.receivedAt,
    visitId: record.visitId,
    sessionId: serverSessionId,
    pathname: "",
    hash: "",
    title: "",
    hostname: "",
    referrerUrl: "",
    referrerHost: "",
    visitorId: serverVisitorId,
    userId: record.userId,
    userName: record.userName,
    country: "",
    region: "",
    regionCode: "",
    city: "",
    continent: "",
    timezone: "",
    organization: "",
    browser: "",
    os: "",
    osVersion: "",
    deviceType: "",
    language: "",
    latitude: null,
    longitude: null,
  });
}
