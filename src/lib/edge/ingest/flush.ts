import { createDatabaseRuntime, type DatabaseStatement } from "@/lib/db";
import type { TrafficVisitSnapshot } from "@/lib/edge/analytics-engine/traffic-writer";
import { clampString } from "@/lib/edge/utils";

import {
  D1_FLUSH_BATCH_SIZE,
  D1_FLUSH_CUSTOM_EVENT_BATCH_SIZE,
  D1_FLUSH_MAX_BATCHES_PER_ALARM,
  FLUSHED_BUFFER_RETENTION_MS,
  HIDDEN_LEAVE_GRACE_MS,
  ORPHAN_CUSTOM_EVENT_TIMEOUT_MS,
  TIMEOUT_FINALIZE_BATCH_SIZE,
  VISIT_TIMEOUT_MS,
  WS_PRESENCE_LEAVE_EVENT,
} from "./constants";
import { flushCustomEventRowIndividually } from "./custom-event-flush";
import {
  type IngestFlushContext,
  recordFlushCounter,
  resolveSitePk,
} from "./flush-types";
import {
  deleteAnalyticsSession,
  readDueAnalyticsSessions,
} from "./session-state";
import {
  visitBindings,
  visitDetailBindings,
  visitDetailsUpdateSql,
  visitStateUpsertSql,
} from "./sql";
import { toUnixSeconds } from "./time";
import type { BufferedCustomEventRow, BufferedVisitRow } from "./types";
interface FlushBufferFields {
  bufferRevision: number;
  flushDueAt: number | null;
  nextDueAt: number | null;
}
type BufferedVisitFlushRow = BufferedVisitRow & Partial<FlushBufferFields>;
type BufferedCustomEventFlushRow = BufferedCustomEventRow &
  Partial<FlushBufferFields>;
// A visit flush is a two-statement D1 group. Keep the existing D1 batch and
// alarm budgets expressed in physical statements rather than buffered rows.
const VISIT_FLUSH_STATEMENT_GROUP_SIZE = 2;
const VISIT_FLUSH_ROW_BATCH_SIZE = Math.max(
  1,
  Math.floor(D1_FLUSH_BATCH_SIZE / VISIT_FLUSH_STATEMENT_GROUP_SIZE),
);
const VISIT_CLEANUP_META_KEY = "buffered_visits_cleanup_due_at";
const VISIT_CLEANUP_META_VERSION = 1;
// The CAS delete expands to four bound variables per candidate. Keep the
// batch below the Durable Object SQLite host-parameter limit while retaining
// a bounded cleanup pass.
const VISIT_CLEANUP_BATCH_SIZE = 20;
const VISIT_CLEANUP_MAX_BATCHES_PER_ALARM = 5;
const VISIT_CLEANUP_RETRY_MS = 60 * 1000;
const ORPHAN_CUSTOM_EVENT_SCAN_LIMIT = D1_FLUSH_CUSTOM_EVENT_BATCH_SIZE * 10;
const ORPHAN_SCAN_CURSOR_KEY = "orphan_custom_event_cursor";
const ORPHAN_SCAN_CURSOR_VERSION = 1;
const MIN_SQLITE_SAFE_TIMESTAMP = -9007199254740991;
interface VisitCleanupMetadataRow {
  metadataValue?: number | null;
}
interface OrphanScanCursor {
  occurredAt: number;
  createdAt: number;
  eventId: string;
}
interface VisitCleanupCandidate {
  visitId: string;
  bufferRevision: number;
  cleanupSortAt?: number | null;
}
function compareTimestampAndVisitId(
  leftTimestamp: number,
  leftVisitId: string,
  rightTimestamp: number,
  rightVisitId: string,
): number {
  if (leftTimestamp !== rightTimestamp) {
    return leftTimestamp - rightTimestamp;
  }
  return leftVisitId < rightVisitId ? -1 : leftVisitId > rightVisitId ? 1 : 0;
}
const FLUSH_RETRY_DELAYS_MS = [
  60 * 1000,
  2 * 60 * 1000,
  4 * 60 * 1000,
  8 * 60 * 1000,
  15 * 60 * 1000,
] as const;
interface TimedOutVisitCandidate {
  visitId: string;
  siteId: string;
  visitorId: string;
  sessionId: string;
  status: string;
  startedAt: number;
  lastActivityAt: number;
  hiddenAt: number | null;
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
  screenSize: string;
  latitude: number | null;
  longitude: number | null;
  perfTtfbMs: number | null;
  perfFcpMs: number | null;
  perfLcpMs: number | null;
  perfCls: number | null;
  perfInpMs: number | null;
}
function trafficVisitSnapshot(
  visit: TimedOutVisitCandidate,
): TrafficVisitSnapshot {
  return {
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
    perfTtfbMs: visit.perfTtfbMs,
    perfFcpMs: visit.perfFcpMs,
    perfLcpMs: visit.perfLcpMs,
    perfCls: visit.perfCls,
    perfInpMs: visit.perfInpMs,
  };
}
async function pushFinalizedVisitRealtimeEvent(
  context: IngestFlushContext,
  visit: TimedOutVisitCandidate,
  eventAt: number,
  durationMs: number | null,
  durationSource: string,
  exitReason: string,
): Promise<void> {
  await context.pushRealtimeRecord({
    id: `leave:${visit.visitId}`,
    eventType: WS_PRESENCE_LEAVE_EVENT,
    eventKind: "leave",
    eventAt,
    siteId: visit.siteId,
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
    screenWidth: visit.screenWidth,
    screenHeight: visit.screenHeight,
    language: visit.language,
    status: "complete",
    endedAt: eventAt,
    finalizedAt: eventAt,
    durationMs,
    durationSource,
    exitReason,
    leaveAt: eventAt,
    latitude: visit.latitude,
    longitude: visit.longitude,
  });
}
export async function flushPendingToD1(
  context: IngestFlushContext,
  force = false,
): Promise<void> {
  let batches = 0;
  while (batches < D1_FLUSH_MAX_BATCHES_PER_ALARM) {
    batches += 1;
    const now = Date.now();
    const dueFilter = force ? "" : "AND flush_due_at <= ?";
    const visitRows = context.sqlAll<BufferedVisitFlushRow>(
      `
        SELECT
          visit_id AS visitId,
          status,
          site_id AS siteId,
          visitor_id AS visitorId,
          session_id AS sessionId,
          started_at AS startedAt,
          last_activity_at AS lastActivityAt,
          ended_at AS endedAt,
          finalized_at AS finalizedAt,
          duration_ms AS durationMs,
          COALESCE(duration_source, '') AS durationSource,
          COALESCE(exit_reason, '') AS exitReason,
          pathname,
          query_string AS queryString,
          hash_fragment AS hashFragment,
          hostname,
          title,
          referrer_url AS referrerUrl,
          referrer_host AS referrerHost,
          utm_source AS utmSource,
          utm_medium AS utmMedium,
          utm_campaign AS utmCampaign,
          utm_term AS utmTerm,
          utm_content AS utmContent,
          is_eu AS isEU,
          country,
          region,
          region_code AS regionCode,
          city,
          continent,
          latitude,
          longitude,
          postal_code AS postalCode,
          metro_code AS metroCode,
          timezone,
          as_organization AS asOrganization,
          ua_raw AS uaRaw,
          browser,
          browser_version AS browserVersion,
          os,
          os_version AS osVersion,
          device_type AS deviceType,
          screen_width AS screenWidth,
          screen_height AS screenHeight,
          language,
          user_id AS userId,
          user_name AS userName,
          perf_ttfb_ms AS perfTtfbMs,
          perf_fcp_ms AS perfFcpMs,
          perf_lcp_ms AS perfLcpMs,
          perf_cls AS perfCls,
          perf_inp_ms AS perfInpMs,
          dirty,
          flush_attempts AS flushAttempts,
          buffer_revision AS bufferRevision,
          flush_due_at AS flushDueAt,
          next_due_at AS nextDueAt,
          created_at AS createdAt,
          updated_at AS updatedAt
        FROM buffered_visits
        WHERE dirty = 1
          AND flush_due_at IS NOT NULL
          ${dueFilter}
        ORDER BY flush_due_at ASC, updated_at ASC, flush_attempts ASC
        LIMIT ?
      `,
      ...(force ? [] : [now]),
      VISIT_FLUSH_ROW_BATCH_SIZE,
    );
    const eventRows = context.sqlAll<BufferedCustomEventFlushRow>(
      `
        SELECT
          event_id AS eventId,
          site_id AS siteId,
          visit_id AS visitId,
          occurred_at AS occurredAt,
          received_at AS receivedAt,
          sequence,
          event_name AS eventName,
          event_data_json AS eventDataJson,
          user_id AS userId,
          dirty,
          flush_attempts AS flushAttempts,
          last_flush_error AS lastFlushError,
          buffer_revision AS bufferRevision,
          flush_due_at AS flushDueAt,
          next_due_at AS nextDueAt,
          created_at AS createdAt
        FROM buffered_custom_events
        WHERE dirty = 1
          AND flush_due_at IS NOT NULL
          ${dueFilter}
        ORDER BY flush_due_at ASC, created_at ASC, flush_attempts ASC
        LIMIT ?
      `,
      ...(force ? [] : [now]),
      D1_FLUSH_CUSTOM_EVENT_BATCH_SIZE,
    );

    if (visitRows.length === 0 && eventRows.length === 0) {
      return;
    }
    context.observability?.info("do.flush.pending_batch");

    if (visitRows.length > 0) {
      try {
        const sitePkById = new Map<string, number>();
        for (const siteId of new Set(visitRows.map((row) => row.siteId))) {
          sitePkById.set(siteId, await resolveSitePk(context, siteId));
        }
        const preparedVisitGroups = visitRows.map((row) => {
          const sitePk = sitePkById.get(row.siteId);
          if (sitePk === undefined) {
            throw new Error(`Missing site identity for ${row.siteId}`);
          }
          return prepareVisitStatements(row, sitePk);
        });
        const preparedVisits = preparedVisitGroups.flat();
        await createDatabaseRuntime(context.env.DB).batch(preparedVisits);
        recordFlushCounter(context, "flushedVisits", visitRows.length);
        markVisitRowsFlushed(context, visitRows);
      } catch (error) {
        void error;
        context.observability?.error("do.flush.visit_batch_failed");
        await flushRowsIndividually(context, visitRows, []);
      }
    }

    let flushedAnyEvent = false;
    for (const eventRow of eventRows) {
      flushedAnyEvent =
        (await flushCustomEventRowIndividually(context, eventRow)) ||
        flushedAnyEvent;
    }

    if (visitRows.length === 0 && eventRows.length > 0 && !flushedAnyEvent) {
      return;
    }

    if (
      visitRows.length < VISIT_FLUSH_ROW_BATCH_SIZE &&
      eventRows.length < D1_FLUSH_CUSTOM_EVENT_BATCH_SIZE
    ) {
      return;
    }
  }
}
export async function cleanupBufferedRows(
  context: IngestFlushContext,
): Promise<void> {
  const now = Date.now();
  const visitCutoff = now - FLUSHED_BUFFER_RETENTION_MS;
  const hiddenFallbackCutoff = now - VISIT_TIMEOUT_MS;
  const eventCutoff = visitCutoff;
  const storedCleanupDueAt = context.getVisitCleanupDueAt?.();
  const cleanupDueAt =
    storedCleanupDueAt === undefined
      ? readVisitCleanupDueAt(context)
      : storedCleanupDueAt;
  const normalizedCleanupDueAt = cleanupDueAt ?? null;
  const nextCleanupDueAt =
    normalizedCleanupDueAt === null
      ? findEarliestVisitCleanupDueAt(context, now)
      : normalizedCleanupDueAt;
  if (normalizedCleanupDueAt === null && nextCleanupDueAt !== null) {
    writeVisitCleanupDueAt(context, nextCleanupDueAt);
  } else if (normalizedCleanupDueAt === null && nextCleanupDueAt === null) {
    context.setVisitCleanupDueAt?.(null);
  }

  let deletedVisits = 0;
  let effectiveCleanupDueAt = nextCleanupDueAt;
  if (nextCleanupDueAt !== null && nextCleanupDueAt <= now) {
    let lastBatchCount = 0;
    for (
      let batch = 0;
      batch < VISIT_CLEANUP_MAX_BATCHES_PER_ALARM;
      batch += 1
    ) {
      const candidates = selectVisitCleanupCandidates(
        context,
        hiddenFallbackCutoff,
        visitCutoff,
      );
      lastBatchCount = candidates.length;
      if (candidates.length === 0) break;
      const conditions = candidates
        .map(
          () =>
            "(visit_id = ? AND buffer_revision = ? AND dirty = 0 AND (status = 'timeout' OR (status NOT IN ('open', 'hidden_pending') AND ((COALESCE(duration_source, '') = 'hidden' OR COALESCE(exit_reason, '') = 'hidden_timeout') AND COALESCE(finalized_at, ended_at, started_at) < ?) OR (NOT (COALESCE(duration_source, '') = 'hidden' OR COALESCE(exit_reason, '') = 'hidden_timeout') AND COALESCE(finalized_at, ended_at, started_at) < ?))))",
        )
        .join(" OR ");
      const bindings = candidates.flatMap((candidate) => [
        candidate.visitId,
        candidate.bufferRevision,
        hiddenFallbackCutoff,
        visitCutoff,
      ]);
      deletedVisits += context.sqlRun(
        `DELETE FROM buffered_visits WHERE ${conditions}`,
        ...bindings,
      );
      if (candidates.length < VISIT_CLEANUP_BATCH_SIZE) break;
    }
    const recomputedDueAt = findEarliestVisitCleanupDueAt(context, now);
    const nextDueAt =
      recomputedDueAt === null
        ? null
        : lastBatchCount >= VISIT_CLEANUP_BATCH_SIZE && recomputedDueAt <= now
          ? now + VISIT_CLEANUP_RETRY_MS
          : recomputedDueAt;
    effectiveCleanupDueAt = nextDueAt;
    if (nextDueAt !== nextCleanupDueAt) {
      writeVisitCleanupDueAt(context, nextDueAt);
    } else {
      context.setVisitCleanupDueAt?.(nextDueAt);
    }
  }
  if (deletedVisits > 0) {
    context.observability?.info("do.cleanup.visit_rows_deleted");
  }
  const deletedEvents = context.sqlRun(
    `
      DELETE FROM buffered_custom_events
      WHERE dirty = 0
        AND occurred_at < ?
    `,
    eventCutoff,
  );
  if (deletedEvents > 0) {
    context.observability?.info("do.cleanup.custom_event_rows_deleted");
  }
  const hasMoreOrphanWork = await cleanupOrphanedCustomEvents(context, now);
  if (hasMoreOrphanWork) {
    const nextOrphanAt = now + VISIT_CLEANUP_RETRY_MS;
    if (
      effectiveCleanupDueAt === null ||
      effectiveCleanupDueAt > nextOrphanAt
    ) {
      writeVisitCleanupDueAt(context, nextOrphanAt);
    }
  }
}
function selectVisitCleanupCandidates(
  context: IngestFlushContext,
  hiddenFallbackCutoff: number,
  visitCutoff: number,
): VisitCleanupCandidate[] {
  const timeoutRows = context.sqlAll<VisitCleanupCandidate>(
    `
      SELECT
        visit_id AS visitId,
        buffer_revision AS bufferRevision,
        COALESCE(finalized_at, ended_at, started_at) AS cleanupSortAt
      FROM buffered_visits
      WHERE dirty = 0
        AND status = 'timeout'
        AND COALESCE(finalized_at, ended_at, started_at) >= ?
      ORDER BY COALESCE(finalized_at, ended_at, started_at) ASC, visit_id ASC
      LIMIT ?
    `,
    MIN_SQLITE_SAFE_TIMESTAMP,
    VISIT_CLEANUP_BATCH_SIZE,
  );
  const normalRows = context.sqlAll<VisitCleanupCandidate>(
    `
      SELECT
        visit_id AS visitId,
        buffer_revision AS bufferRevision,
        COALESCE(finalized_at, ended_at, started_at) AS cleanupSortAt
      FROM buffered_visits
      WHERE dirty = 0
        AND status NOT IN ('open', 'hidden_pending', 'timeout')
        AND COALESCE(duration_source, '') != 'hidden'
        AND COALESCE(exit_reason, '') != 'hidden_timeout'
        AND COALESCE(finalized_at, ended_at, started_at) < ?
      ORDER BY COALESCE(finalized_at, ended_at, started_at) ASC, visit_id ASC
      LIMIT ?
    `,
    visitCutoff,
    VISIT_CLEANUP_BATCH_SIZE,
  );
  const hiddenRows = context.sqlAll<VisitCleanupCandidate>(
    `
      SELECT
        visit_id AS visitId,
        buffer_revision AS bufferRevision,
        COALESCE(finalized_at, ended_at, started_at) AS cleanupSortAt
      FROM buffered_visits
      WHERE dirty = 0
        AND status NOT IN ('open', 'hidden_pending', 'timeout')
        AND (
          COALESCE(duration_source, '') = 'hidden'
          OR COALESCE(exit_reason, '') = 'hidden_timeout'
        )
        AND COALESCE(finalized_at, ended_at, started_at) < ?
      ORDER BY COALESCE(finalized_at, ended_at, started_at) ASC, visit_id ASC
      LIMIT ?
    `,
    hiddenFallbackCutoff,
    VISIT_CLEANUP_BATCH_SIZE,
  );
  return [...timeoutRows, ...normalRows, ...hiddenRows]
    .sort((left, right) =>
      compareTimestampAndVisitId(
        left.cleanupSortAt ?? Number.NEGATIVE_INFINITY,
        left.visitId,
        right.cleanupSortAt ?? Number.NEGATIVE_INFINITY,
        right.visitId,
      ),
    )
    .slice(0, VISIT_CLEANUP_BATCH_SIZE)
    .map(({ visitId, bufferRevision }) => ({ visitId, bufferRevision }));
}
function readVisitCleanupDueAt(
  context: IngestFlushContext,
): number | null | undefined {
  const row = context.sqlOne<VisitCleanupMetadataRow>(
    `
      SELECT metadata_value AS metadataValue
      FROM ingest_schema_metadata
      WHERE metadata_key = ? AND version = ?
      LIMIT 1
    `,
    VISIT_CLEANUP_META_KEY,
    VISIT_CLEANUP_META_VERSION,
  );
  if (!row) return null;
  const value = row.metadataValue;
  return typeof value === "number" && Number.isFinite(value)
    ? Math.trunc(value)
    : null;
}
function writeVisitCleanupDueAt(
  context: IngestFlushContext,
  dueAt: number | null,
): void {
  context.sqlRun(
    `
      INSERT INTO ingest_schema_metadata (
        metadata_key, version, metadata_value
      ) VALUES (?, ?, ?)
      ON CONFLICT(metadata_key) DO UPDATE SET
        version = excluded.version,
        metadata_value = excluded.metadata_value
    `,
    VISIT_CLEANUP_META_KEY,
    VISIT_CLEANUP_META_VERSION,
    dueAt,
  );
  context.setVisitCleanupDueAt?.(dueAt);
}
function findEarliestVisitCleanupDueAt(
  context: IngestFlushContext,
  now: number,
): number | null {
  const timeoutRow = context.sqlOne<{ visitId: string }>(
    `
      SELECT visit_id AS visitId
      FROM buffered_visits
      WHERE dirty = 0
        AND status = 'timeout'
        AND COALESCE(finalized_at, ended_at, started_at) >= ?
      ORDER BY COALESCE(finalized_at, ended_at, started_at) ASC, visit_id ASC
      LIMIT 1
    `,
    MIN_SQLITE_SAFE_TIMESTAMP,
  );
  if (timeoutRow?.visitId) {
    return now;
  }

  const normalRow = context.sqlOne<{ eventAt: number | null }>(
    `
      SELECT COALESCE(finalized_at, ended_at, started_at) AS eventAt
      FROM buffered_visits
      WHERE dirty = 0
        AND status NOT IN ('open', 'hidden_pending', 'timeout')
        AND COALESCE(duration_source, '') != 'hidden'
        AND COALESCE(exit_reason, '') != 'hidden_timeout'
        AND COALESCE(finalized_at, ended_at, started_at) >= ?
      ORDER BY COALESCE(finalized_at, ended_at, started_at) ASC, visit_id ASC
      LIMIT 1
    `,
    MIN_SQLITE_SAFE_TIMESTAMP,
  );
  const hiddenRow = context.sqlOne<{ eventAt: number | null }>(
    `
      SELECT COALESCE(finalized_at, ended_at, started_at) AS eventAt
      FROM buffered_visits
      WHERE dirty = 0
        AND status NOT IN ('open', 'hidden_pending', 'timeout')
        AND (
          COALESCE(duration_source, '') = 'hidden'
          OR COALESCE(exit_reason, '') = 'hidden_timeout'
        )
        AND COALESCE(finalized_at, ended_at, started_at) >= ?
      ORDER BY COALESCE(finalized_at, ended_at, started_at) ASC, visit_id ASC
      LIMIT 1
    `,
    MIN_SQLITE_SAFE_TIMESTAMP,
  );

  let earliest: number | null = null;
  if (
    typeof normalRow?.eventAt === "number" &&
    Number.isFinite(normalRow.eventAt)
  ) {
    earliest = Math.trunc(normalRow.eventAt) + FLUSHED_BUFFER_RETENTION_MS;
  }
  if (
    typeof hiddenRow?.eventAt === "number" &&
    Number.isFinite(hiddenRow.eventAt)
  ) {
    const hiddenDueAt = Math.trunc(hiddenRow.eventAt) + VISIT_TIMEOUT_MS;
    earliest =
      earliest === null ? hiddenDueAt : Math.min(earliest, hiddenDueAt);
  }
  return earliest;
}
export async function flushTimeouts(
  context: IngestFlushContext,
): Promise<void> {
  const now = Date.now();
  await flushHiddenFallbacks(context, now);
  const timeoutCutoff = now - VISIT_TIMEOUT_MS;
  const timedOutColumns = `
        visit_id AS visitId,
        site_id AS siteId,
        visitor_id AS visitorId,
        session_id AS sessionId,
        status,
        started_at AS startedAt,
        last_activity_at AS lastActivityAt,
        hidden_at AS hiddenAt,
        pathname,
        query_string AS queryString,
        hash_fragment AS hash,
        title,
        hostname,
        referrer_url AS referrerUrl,
        referrer_host AS referrerHost,
        utm_source AS utmSource,
        utm_medium AS utmMedium,
        utm_campaign AS utmCampaign,
        utm_term AS utmTerm,
        utm_content AS utmContent,
        user_id AS userId,
        user_name AS userName,
        is_eu AS isEU,
        country,
        region,
        region_code AS regionCode,
        city,
        continent,
        postal_code AS postalCode,
        metro_code AS metroCode,
        timezone,
        as_organization AS organization,
        ua_raw AS uaRaw,
        browser,
        browser_version AS browserVersion,
        os,
        os_version AS osVersion,
        device_type AS deviceType,
        language,
        screen_width AS screenWidth,
        screen_height AS screenHeight,
        CASE
          WHEN screen_width IS NOT NULL AND screen_height IS NOT NULL
            THEN CAST(screen_width AS TEXT) || 'x' || CAST(screen_height AS TEXT)
          ELSE ''
        END AS screenSize,
        latitude,
        longitude,
        perf_ttfb_ms AS perfTtfbMs,
        perf_fcp_ms AS perfFcpMs,
        perf_lcp_ms AS perfLcpMs,
        perf_cls AS perfCls,
        perf_inp_ms AS perfInpMs
  `;
  const openRows = context.sqlAll<TimedOutVisitCandidate>(
    `
      SELECT
        ${timedOutColumns}
      FROM buffered_visits
      WHERE status = 'open'
        AND last_activity_at <= ?
      ORDER BY last_activity_at ASC, started_at ASC, visit_id ASC
      LIMIT ?
    `,
    timeoutCutoff,
    TIMEOUT_FINALIZE_BATCH_SIZE,
  );
  const hiddenNullRows = context.sqlAll<TimedOutVisitCandidate>(
    `
      SELECT
        ${timedOutColumns}
      FROM buffered_visits
      WHERE status = 'hidden_pending'
        AND hidden_at IS NULL
        AND last_activity_at <= ?
      ORDER BY last_activity_at ASC, started_at ASC, visit_id ASC
      LIMIT ?
    `,
    timeoutCutoff,
    TIMEOUT_FINALIZE_BATCH_SIZE,
  );
  const rows = [...openRows, ...hiddenNullRows]
    .sort((left, right) => {
      if (left.lastActivityAt !== right.lastActivityAt) {
        return left.lastActivityAt - right.lastActivityAt;
      }
      if (left.startedAt !== right.startedAt) {
        return left.startedAt - right.startedAt;
      }
      return compareTimestampAndVisitId(0, left.visitId, 0, right.visitId);
    })
    .slice(0, TIMEOUT_FINALIZE_BATCH_SIZE);
  if (rows.length > 0) {
    context.observability?.info("do.timeout_visits_found");
  }

  for (const visit of rows) {
    const rowsWritten = context.sqlRun(
      `
        UPDATE buffered_visits
        SET status = 'timeout',
            last_activity_at = ?,
            hidden_at = NULL,
            ended_at = ?,
            finalized_at = ?,
            duration_ms = NULL,
            duration_source = 'timeout',
            dirty = 1,
            updated_at = ?,
            flush_due_at = CASE
              WHEN flush_due_at IS NULL OR flush_due_at > ? THEN ?
              ELSE flush_due_at
            END,
            next_due_at = CASE
              WHEN flush_due_at IS NULL OR flush_due_at > ? THEN ?
              ELSE flush_due_at
            END,
            buffer_revision = buffer_revision + 1
        WHERE site_id = ?
          AND visit_id = ?
          AND (status = 'open' OR (status = 'hidden_pending' AND hidden_at IS NULL))
      `,
      now,
      now,
      now,
      toUnixSeconds(now),
      now,
      now,
      now,
      now,
      visit.siteId,
      visit.visitId,
    );
    if (rowsWritten === 0) continue;
    context.writeTrafficVisitFinalizedFact?.({
      visit: trafficVisitSnapshot(visit),
      receivedAt: now,
      endedAt: now,
      durationMs: null,
      durationSource: "timeout",
      exitReason: "timeout",
    });
    if (!context.hasOpenVisitsForVisitor(visit.siteId, visit.visitorId)) {
      await pushFinalizedVisitRealtimeEvent(
        context,
        visit,
        now,
        null,
        "timeout",
        "timeout",
      );
    }
  }
}
async function flushHiddenFallbacks(
  context: IngestFlushContext,
  now: number,
): Promise<void> {
  const rows = context.sqlAll<TimedOutVisitCandidate>(
    `
      SELECT
        visit_id AS visitId,
        site_id AS siteId,
        visitor_id AS visitorId,
        session_id AS sessionId,
        status,
        started_at AS startedAt,
        last_activity_at AS lastActivityAt,
        hidden_at AS hiddenAt,
        pathname,
        query_string AS queryString,
        hash_fragment AS hash,
        title,
        hostname,
        referrer_url AS referrerUrl,
        referrer_host AS referrerHost,
        utm_source AS utmSource,
        utm_medium AS utmMedium,
        utm_campaign AS utmCampaign,
        utm_term AS utmTerm,
        utm_content AS utmContent,
        user_id AS userId,
        user_name AS userName,
        is_eu AS isEU,
        country,
        region,
        region_code AS regionCode,
        city,
        continent,
        postal_code AS postalCode,
        metro_code AS metroCode,
        timezone,
        as_organization AS organization,
        ua_raw AS uaRaw,
        browser,
        browser_version AS browserVersion,
        os,
        os_version AS osVersion,
        device_type AS deviceType,
        language,
        screen_width AS screenWidth,
        screen_height AS screenHeight,
        CASE
          WHEN screen_width IS NOT NULL AND screen_height IS NOT NULL
            THEN CAST(screen_width AS TEXT) || 'x' || CAST(screen_height AS TEXT)
          ELSE ''
        END AS screenSize,
        latitude,
        longitude,
        perf_ttfb_ms AS perfTtfbMs,
        perf_fcp_ms AS perfFcpMs,
        perf_lcp_ms AS perfLcpMs,
        perf_cls AS perfCls,
        perf_inp_ms AS perfInpMs
      FROM buffered_visits
      WHERE status = 'hidden_pending'
        AND hidden_at IS NOT NULL
        AND hidden_at <= ?
      LIMIT ?
    `,
    now - HIDDEN_LEAVE_GRACE_MS,
    TIMEOUT_FINALIZE_BATCH_SIZE,
  );
  if (rows.length > 0) {
    context.observability?.info("do.hidden_fallbacks_found");
  }

  for (const visit of rows) {
    const hiddenAt = Math.max(visit.hiddenAt ?? now, visit.startedAt);
    const durationMs = Math.max(0, hiddenAt - visit.startedAt);
    const rowsWritten = context.sqlRun(
      `
        UPDATE buffered_visits
        SET status = 'complete',
            last_activity_at = ?,
            hidden_at = NULL,
            ended_at = ?,
            finalized_at = ?,
            duration_ms = ?,
            duration_source = 'hidden',
            exit_reason = 'hidden_timeout',
            dirty = 1,
            updated_at = ?,
            flush_due_at = CASE
              WHEN flush_due_at IS NULL OR flush_due_at > ? THEN ?
              ELSE flush_due_at
            END,
            next_due_at = CASE
              WHEN flush_due_at IS NULL OR flush_due_at > ? THEN ?
              ELSE flush_due_at
            END,
            buffer_revision = buffer_revision + 1
        WHERE site_id = ? AND visit_id = ? AND status = 'hidden_pending'
      `,
      hiddenAt,
      hiddenAt,
      hiddenAt,
      durationMs,
      toUnixSeconds(now),
      now,
      now,
      now,
      now,
      visit.siteId,
      visit.visitId,
    );
    if (rowsWritten === 0) continue;
    context.writeTrafficVisitFinalizedFact?.({
      visit: trafficVisitSnapshot(visit),
      receivedAt: now,
      endedAt: hiddenAt,
      durationMs,
      durationSource: "hidden",
      exitReason: "hidden_timeout",
    });
    if (!context.hasOpenVisitsForVisitor(visit.siteId, visit.visitorId)) {
      await pushFinalizedVisitRealtimeEvent(
        context,
        visit,
        hiddenAt,
        durationMs,
        "hidden",
        "hidden_timeout",
      );
    }
  }
  flushExpiredAnalyticsSessions(context, now);
}
function flushExpiredAnalyticsSessions(
  context: IngestFlushContext,
  now: number,
): void {
  const sessions = readDueAnalyticsSessions(context, now);
  for (const session of sessions) {
    const lastVisit = context.sqlOne<{
      title: string;
      hostname: string;
      referrerHost: string;
      utmSource: string;
      utmMedium: string;
      utmCampaign: string;
      browser: string;
      browserVersion: string;
      os: string;
      osVersion: string;
      language: string;
      region: string;
      city: string;
      timezone: string;
      asOrganization: string;
      latitude: number | null;
      longitude: number | null;
      screenWidth: number | null;
      screenHeight: number | null;
    }>(
      `
        SELECT title, hostname, referrer_host AS referrerHost,
               utm_source AS utmSource, utm_medium AS utmMedium,
               utm_campaign AS utmCampaign, browser,
               browser_version AS browserVersion, os,
               os_version AS osVersion, language, region, city, timezone,
               as_organization AS asOrganization, latitude, longitude,
               screen_width AS screenWidth, screen_height AS screenHeight
        FROM buffered_visits
        WHERE site_id = ? AND visit_id = ?
        LIMIT 1
      `,
      session.siteId,
      session.lastVisitId,
    );
    context.writeTrafficSessionEndedFact?.({
      ...session,
      receivedAt: now,
      endedAt: Math.max(now, session.lastActivityAt),
      lastVisit: lastVisit ?? undefined,
    });
    deleteAnalyticsSession(context, session.sessionId);
  }
}
function markVisitRowsFlushed(
  context: IngestFlushContext,
  rows: BufferedVisitFlushRow[],
): void {
  if (rows.length === 0) return;
  const conditions = rows
    .map(() => "(visit_id = ? AND buffer_revision = ?)")
    .join(" OR ");
  const bindings = rows.flatMap((row) => [row.visitId, bufferRevisionOf(row)]);
  const updated = context.sqlRun(
    `
      UPDATE buffered_visits
      SET
        dirty = 0,
        flush_attempts = 0,
        last_flush_error = NULL,
        flush_due_at = NULL,
        next_due_at = CASE
          WHEN status = 'open' THEN last_activity_at + ${VISIT_TIMEOUT_MS}
          WHEN status = 'hidden_pending' THEN
            COALESCE(hidden_at, last_activity_at) +
            CASE
              WHEN hidden_at IS NULL THEN ${VISIT_TIMEOUT_MS}
              ELSE ${HIDDEN_LEAVE_GRACE_MS}
            END
          ELSE NULL
        END
      WHERE ${conditions}
    `,
    ...bindings,
  );
  void updated;
  scheduleVisitCleanupForRows(context, rows, Date.now());
}
function scheduleVisitCleanupForRows(
  context: IngestFlushContext,
  rows: readonly BufferedVisitFlushRow[],
  now: number,
): void {
  let candidateDueAt: number | null = null;
  for (const row of rows) {
    if (row.status === "open" || row.status === "hidden_pending") continue;
    const eventAt = row.finalizedAt ?? row.endedAt ?? row.startedAt;
    const dueAt =
      row.status === "timeout"
        ? now
        : eventAt +
          (row.durationSource === "hidden" ||
          row.exitReason === "hidden_timeout"
            ? VISIT_TIMEOUT_MS
            : FLUSHED_BUFFER_RETENTION_MS);
    candidateDueAt =
      candidateDueAt === null ? dueAt : Math.min(candidateDueAt, dueAt);
  }
  if (candidateDueAt === null) return;

  const knownDueAt = context.getVisitCleanupDueAt?.();
  const currentDueAt =
    knownDueAt === undefined ? readVisitCleanupDueAt(context) : knownDueAt;
  const normalizedCurrentDueAt = currentDueAt ?? null;
  if (
    normalizedCurrentDueAt !== null &&
    normalizedCurrentDueAt <= candidateDueAt
  )
    return;
  writeVisitCleanupDueAt(context, candidateDueAt);
}
function markVisitRowsFailed(
  context: IngestFlushContext,
  rows: BufferedVisitFlushRow[],
  errorMessage: string,
): void {
  if (rows.length === 0) return;
  const now = Date.now();
  for (const row of rows) {
    const retryAt = now + retryDelayFor(row.flushAttempts);
    const updated = context.sqlRun(
      `UPDATE buffered_visits SET flush_attempts = ?, last_flush_error = ?, flush_due_at = ?, next_due_at = ? WHERE visit_id = ? AND buffer_revision = ?`,
      row.flushAttempts + 1,
      errorMessage,
      retryAt,
      nextDueAtAfterRetry(row, retryAt),
      row.visitId,
      bufferRevisionOf(row),
    );
    void updated;
  }
}
function bufferRevisionOf(row: Partial<FlushBufferFields>): number {
  return row.bufferRevision ?? 0;
}
function retryDelayFor(previousAttempts: number): number {
  const attempt = Number.isFinite(previousAttempts)
    ? Math.max(0, Math.floor(previousAttempts))
    : 0;
  return (
    FLUSH_RETRY_DELAYS_MS[
      Math.min(attempt, FLUSH_RETRY_DELAYS_MS.length - 1)
    ] ?? FLUSH_RETRY_DELAYS_MS[0]
  );
}
function nextDueAtAfterRetry(
  row: Partial<FlushBufferFields>,
  retryAt: number,
): number {
  if (
    row.nextDueAt === undefined ||
    row.nextDueAt === null ||
    row.nextDueAt === row.flushDueAt
  ) {
    return retryAt;
  }
  return Math.min(row.nextDueAt, retryAt);
}
function prepareVisitStatements(
  row: BufferedVisitRow,
  sitePk: number,
): DatabaseStatement[] {
  return [
    {
      sql: visitStateUpsertSql(row.status),
      bindings: visitBindings(row, sitePk),
      tag: "ingest.visits.upsert_state",
    },
    {
      sql: visitDetailsUpdateSql(row.status),
      bindings: visitDetailBindings(row),
      tag: "ingest.visits.update_details",
    },
  ];
}
async function flushRowsIndividually(
  context: IngestFlushContext,
  visitRows: BufferedVisitRow[],
  eventRows: BufferedCustomEventRow[],
): Promise<void> {
  for (const row of visitRows) {
    await flushVisitRowIndividually(context, row);
  }
  for (const row of eventRows) {
    await flushCustomEventRowIndividually(context, row);
  }
}
async function flushVisitRowIndividually(
  context: IngestFlushContext,
  row: BufferedVisitRow,
): Promise<void> {
  try {
    const sitePk = await resolveSitePk(context, row.siteId);
    await createDatabaseRuntime(context.env.DB).batch(
      prepareVisitStatements(row, sitePk),
    );
    recordFlushCounter(context, "flushedVisits");
    markVisitRowsFlushed(context, [row]);
  } catch (error) {
    const message = clampString(
      String(error instanceof Error ? error.message : error),
      400,
    );
    context.observability?.error("do.flush.visit_failed");
    markVisitRowsFailed(context, [row], message);
  }
}
function readOrphanScanCursor(
  context: IngestFlushContext,
): OrphanScanCursor | null {
  try {
    const row = context.sqlOne<{ metadataText?: string | null }>(
      `
        SELECT metadata_text AS metadataText
        FROM ingest_schema_metadata
        WHERE metadata_key = ? AND version = ?
        LIMIT 1
      `,
      ORPHAN_SCAN_CURSOR_KEY,
      ORPHAN_SCAN_CURSOR_VERSION,
    );
    if (!row?.metadataText) return null;
    const parsed = JSON.parse(row.metadataText) as Partial<OrphanScanCursor>;
    if (
      typeof parsed.occurredAt === "number" &&
      Number.isFinite(parsed.occurredAt) &&
      typeof parsed.createdAt === "number" &&
      Number.isFinite(parsed.createdAt) &&
      typeof parsed.eventId === "string" &&
      parsed.eventId.length > 0
    ) {
      return {
        occurredAt: Math.trunc(parsed.occurredAt),
        createdAt: Math.trunc(parsed.createdAt),
        eventId: parsed.eventId,
      };
    }
  } catch {
    // Ignore malformed cursor and resume from the oldest pending events.
  }
  return null;
}
function writeOrphanScanCursor(
  context: IngestFlushContext,
  cursor: OrphanScanCursor | null,
): void {
  context.sqlRun(
    `
      INSERT INTO ingest_schema_metadata (
        metadata_key, version, metadata_text
      ) VALUES (?, ?, ?)
      ON CONFLICT(metadata_key) DO UPDATE SET
        version = excluded.version,
        metadata_text = excluded.metadata_text
    `,
    ORPHAN_SCAN_CURSOR_KEY,
    ORPHAN_SCAN_CURSOR_VERSION,
    cursor ? JSON.stringify(cursor) : null,
  );
}
async function cleanupOrphanedCustomEvents(
  context: IngestFlushContext,
  now: number,
): Promise<boolean> {
  const cutoffMs = now - ORPHAN_CUSTOM_EVENT_TIMEOUT_MS;
  const cursor = readOrphanScanCursor(context);
  const queryWindow = (after: OrphanScanCursor | null) =>
    context.sqlAll<{
      eventId: string;
      siteId: string;
      visitId: string;
      bufferRevision?: number;
      occurredAt: number;
      createdAt: number;
      isOrphan: number;
    }>(
      `
        SELECT
          e.event_id AS eventId,
          e.site_id AS siteId,
          e.visit_id AS visitId,
          e.buffer_revision AS bufferRevision,
          e.occurred_at AS occurredAt,
          e.created_at AS createdAt,
          CASE
            WHEN EXISTS (
              SELECT 1
              FROM buffered_visits v
              WHERE v.site_id = e.site_id
                AND v.visit_id = e.visit_id
            ) THEN 0
            ELSE 1
          END AS isOrphan
        FROM buffered_custom_events e
        WHERE e.dirty = 1
          AND e.occurred_at <= ?
          ${after ? "AND (e.occurred_at, e.created_at, e.event_id) > (?, ?, ?)" : ""}
        ORDER BY e.occurred_at ASC, e.created_at ASC, e.event_id ASC
        LIMIT ?
      `,
      ...(after
        ? [
            cutoffMs,
            after.occurredAt,
            after.createdAt,
            after.eventId,
            ORPHAN_CUSTOM_EVENT_SCAN_LIMIT + 1,
          ]
        : [cutoffMs, ORPHAN_CUSTOM_EVENT_SCAN_LIMIT + 1]),
    );

  const initialScanned = queryWindow(cursor);
  const rawScanned =
    initialScanned.length === 0 && cursor !== null
      ? queryWindow(null)
      : initialScanned;
  const hasRowsBeyondWindow =
    rawScanned.length > ORPHAN_CUSTOM_EVENT_SCAN_LIMIT;
  const scanned = hasRowsBeyondWindow
    ? rawScanned.slice(0, ORPHAN_CUSTOM_EVENT_SCAN_LIMIT)
    : rawScanned;

  const orphanCandidates = scanned.filter((row) => row.isOrphan === 1);
  const rows = orphanCandidates.slice(0, D1_FLUSH_CUSTOM_EVENT_BATCH_SIZE);
  const hasRemainingOrphansInWindow =
    orphanCandidates.length > D1_FLUSH_CUSTOM_EVENT_BATCH_SIZE;

  let nextCursor: OrphanScanCursor | null = null;
  if (hasRowsBeyondWindow) {
    const boundaryRow = hasRemainingOrphansInWindow
      ? rows[rows.length - 1]
      : scanned[scanned.length - 1];
    if (boundaryRow) {
      nextCursor = {
        occurredAt: boundaryRow.occurredAt,
        createdAt: boundaryRow.createdAt,
        eventId: boundaryRow.eventId,
      };
    }
  }
  const hasMoreOrphanWork = hasRowsBeyondWindow || hasRemainingOrphansInWindow;

  if (rows.length === 0) {
    if (nextCursor !== null || cursor !== null) {
      writeOrphanScanCursor(context, nextCursor);
    }
    return hasMoreOrphanWork;
  }

  const orphanRows: Array<{
    eventId: string;
    bufferRevision?: number;
  }> = [];
  for (const row of rows) {
    const persistedVisit = await context.readPersistedVisitRow(
      row.siteId,
      row.visitId,
    );
    if (persistedVisit) {
      context.insertBufferedVisitRow(persistedVisit);
      continue;
    }
    const localVisit = context.sqlOne<{ ok: number }>(
      `
        SELECT 1 AS ok
        FROM buffered_visits
        WHERE site_id = ? AND visit_id = ?
        LIMIT 1
      `,
      row.siteId,
      row.visitId,
    );
    if (localVisit) continue;
    orphanRows.push(row);
  }

  if (orphanRows.length > 0) {
    const conditions = orphanRows
      .map(() => "(event_id = ? AND buffer_revision = ?)")
      .join(" OR ");
    const bindings = orphanRows.flatMap((row) => [
      row.eventId,
      row.bufferRevision ?? 0,
    ]);
    const deleted = context.sqlRun(
      `DELETE FROM buffered_custom_events WHERE ${conditions}`,
      ...bindings,
    );
    void deleted;
    context.observability?.warn("do.cleanup.orphan_custom_events_deleted");
  }

  if (nextCursor !== null || cursor !== null) {
    writeOrphanScanCursor(context, nextCursor);
  }
  void cutoffMs;
  return hasMoreOrphanWork;
}
