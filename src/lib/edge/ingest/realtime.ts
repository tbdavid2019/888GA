import {
  ACTIVE_NOW_WINDOW_MS,
  RECENT_EVENT_QUERY_SCAN_LIMIT,
  RECENT_EVENT_RETENTION_MS,
  WS_PRESENCE_LEAVE_EVENT,
} from "./constants";
import {
  type RealtimeSnapshotRecord,
  toRealtimePayload,
  toRealtimeVisitPayload,
} from "./normalize";
import type { SqlBinding } from "./sql";
import type { SqlReader, VisitRow } from "./types";
type RealtimeContext = Pick<SqlReader, "sqlAll">;
export const DEFAULT_REALTIME_EVENT_LIMIT = 5000;

interface RealtimeEventQueryRow extends RealtimeSnapshotRecord {
  previousVisitJson?: string | null;
}

function hydratePreviousVisit(
  row: RealtimeEventQueryRow,
): RealtimeSnapshotRecord {
  const { previousVisitJson, ...record } = row;
  if (previousVisitJson) {
    try {
      const parsed = JSON.parse(previousVisitJson) as unknown;
      if (Array.isArray(parsed)) {
        record.previousVisitId = typeof parsed[0] === "string" ? parsed[0] : "";
        record.previousVisitStartedAt =
          typeof parsed[1] === "number" && Number.isFinite(parsed[1])
            ? parsed[1]
            : null;
        return record;
      }
    } catch {
      // Ignore malformed JSON and fall back to empty previous-visit fields.
    }
  }
  record.previousVisitId = "";
  record.previousVisitStartedAt = null;
  return record;
}

export function snapshotQueryParams(url: URL): {
  fromMs: number;
  toMs: number;
  limit: number;
} {
  const fromMsRaw = Number(url.searchParams.get("from") || "0");
  const toMsRaw = Number(url.searchParams.get("to") || String(Date.now()));
  const limitRaw = Number(
    url.searchParams.get("limit") || String(DEFAULT_REALTIME_EVENT_LIMIT),
  );

  const fromMs = Number.isFinite(fromMsRaw)
    ? Math.max(0, Math.floor(fromMsRaw))
    : 0;
  const toMs = Number.isFinite(toMsRaw)
    ? Math.max(fromMs, Math.floor(toMsRaw))
    : Date.now();
  const limit = Number.isFinite(limitRaw)
    ? Math.min(RECENT_EVENT_QUERY_SCAN_LIMIT, Math.max(1, Math.floor(limitRaw)))
    : DEFAULT_REALTIME_EVENT_LIMIT;

  return { fromMs, toMs, limit };
}
export function readRecentRealtimeEvents(
  context: Pick<SqlReader, "sqlAll">,
  fromMs: number,
  toMs: number,
  limit?: number,
): Array<Record<string, unknown>> {
  const hasLimit = typeof limit === "number";
  const branchLimit = (column: string): string =>
    hasLimit ? `\n          ORDER BY ${column} DESC\n          LIMIT ?` : "";
  const outerLimitClause = hasLimit ? "\n          LIMIT ?" : "";
  const bindings: SqlBinding[] = hasLimit
    ? [fromMs, toMs, limit, fromMs, toMs, limit, fromMs, toMs, limit, limit]
    : [fromMs, toMs, fromMs, toMs, fromMs, toMs];

  const rows = context.sqlAll<RealtimeEventQueryRow>(
    `
      SELECT
        top_events.*,
        CASE
          WHEN top_events.sessionId <> '' AND top_events.startedAt IS NOT NULL
            THEN (
              SELECT json_array(previous.visit_id, previous.started_at)
              FROM buffered_visits previous
              WHERE previous.site_id = top_events.siteId
                AND previous.session_id = top_events.sessionId
                AND previous.started_at < top_events.startedAt
              ORDER BY previous.started_at DESC, previous.visit_id DESC
              LIMIT 1
            )
          ELSE NULL
        END AS previousVisitJson
      FROM (
        SELECT *
        FROM (
          SELECT * FROM (
            SELECT
            visit_id AS id,
            'visit' AS eventType,
            'pageview' AS eventKind,
            started_at AS eventAt,
            site_id AS siteId,
            '' AS traceId,
            NULL AS receivedAt,
            NULL AS sequence,
            '' AS eventName,
            NULL AS eventDataJson,
            visit_id AS visitId,
            session_id AS sessionId,
            started_at AS startedAt,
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
            visitor_id AS visitorId,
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
            screen_width AS screenWidth,
            screen_height AS screenHeight,
            language,
            status,
            hidden_at AS hiddenAt,
            ended_at AS endedAt,
            finalized_at AS finalizedAt,
            duration_ms AS durationMs,
            duration_source AS durationSource,
            exit_reason AS exitReason,
            ended_at AS leaveAt,
            '' AS performanceVisitId,
            CASE
              WHEN perf_ttfb_ms IS NULL AND perf_fcp_ms IS NULL
                AND perf_lcp_ms IS NULL AND perf_cls IS NULL AND perf_inp_ms IS NULL
                THEN NULL
              ELSE json_object(
                'ttfb', perf_ttfb_ms,
                'fcp', perf_fcp_ms,
                'lcp', perf_lcp_ms,
                'cls', perf_cls,
                'inp', perf_inp_ms
              )
            END AS performance,
            CASE
              WHEN status = 'hidden_pending' THEN 'hidden'
              WHEN status = 'open' THEN 'visible'
              ELSE ''
            END AS visibilityState,
            latitude,
            longitude
          FROM buffered_visits v
          WHERE started_at BETWEEN ? AND ?${branchLimit("started_at")}
        )
        UNION ALL
        SELECT * FROM (
          SELECT
            event_id AS id,
            event_name AS eventType,
            'custom_event' AS eventKind,
            occurred_at AS eventAt,
            e.site_id AS siteId,
            '' AS traceId,
            e.received_at AS receivedAt,
            e.sequence AS sequence,
            e.event_name AS eventName,
            e.event_data_json AS eventDataJson,
            COALESCE(v.visit_id, '') AS visitId,
            COALESCE(v.session_id, '') AS sessionId,
            v.started_at AS startedAt,
            COALESCE(v.pathname, '') AS pathname,
            COALESCE(v.query_string, '') AS queryString,
            COALESCE(v.hash_fragment, '') AS hash,
            COALESCE(v.title, '') AS title,
            COALESCE(v.hostname, '') AS hostname,
            COALESCE(v.referrer_url, '') AS referrerUrl,
            COALESCE(v.referrer_host, '') AS referrerHost,
            COALESCE(v.utm_source, '') AS utmSource,
            COALESCE(v.utm_medium, '') AS utmMedium,
            COALESCE(v.utm_campaign, '') AS utmCampaign,
            COALESCE(v.utm_term, '') AS utmTerm,
            COALESCE(v.utm_content, '') AS utmContent,
            COALESCE(v.visitor_id, '') AS visitorId,
            COALESCE(NULLIF(e.user_id, ''), v.user_id, '') AS userId,
            COALESCE(v.user_name, '') AS userName,
            v.is_eu AS isEU,
            COALESCE(v.country, '') AS country,
            COALESCE(v.region, '') AS region,
            COALESCE(v.region_code, '') AS regionCode,
            COALESCE(v.city, '') AS city,
            COALESCE(v.continent, '') AS continent,
            COALESCE(v.postal_code, '') AS postalCode,
            COALESCE(v.metro_code, '') AS metroCode,
            COALESCE(v.timezone, '') AS timezone,
            COALESCE(v.as_organization, '') AS organization,
            COALESCE(v.ua_raw, '') AS uaRaw,
            COALESCE(v.browser, '') AS browser,
            COALESCE(v.browser_version, '') AS browserVersion,
            COALESCE(v.os, '') AS os,
            COALESCE(v.os_version, '') AS osVersion,
            COALESCE(v.device_type, '') AS deviceType,
            v.screen_width AS screenWidth,
            v.screen_height AS screenHeight,
            COALESCE(v.language, '') AS language,
            COALESCE(v.status, '') AS status,
            v.hidden_at AS hiddenAt,
            v.ended_at AS endedAt,
            v.finalized_at AS finalizedAt,
            v.duration_ms AS durationMs,
            COALESCE(v.duration_source, '') AS durationSource,
            COALESCE(v.exit_reason, '') AS exitReason,
            v.ended_at AS leaveAt,
            '' AS performanceVisitId,
            CASE
              WHEN v.perf_ttfb_ms IS NULL AND v.perf_fcp_ms IS NULL
                AND v.perf_lcp_ms IS NULL AND v.perf_cls IS NULL AND v.perf_inp_ms IS NULL
                THEN NULL
              ELSE json_object(
                'ttfb', v.perf_ttfb_ms,
                'fcp', v.perf_fcp_ms,
                'lcp', v.perf_lcp_ms,
                'cls', v.perf_cls,
                'inp', v.perf_inp_ms
              )
            END AS performance,
            CASE
              WHEN v.status = 'hidden_pending' THEN 'hidden'
              WHEN v.status = 'open' THEN 'visible'
              ELSE ''
            END AS visibilityState,
            v.latitude AS latitude,
            v.longitude AS longitude
          FROM buffered_custom_events e
          LEFT JOIN buffered_visits v
            ON v.site_id = e.site_id
           AND v.visit_id = e.visit_id
          WHERE e.occurred_at BETWEEN ? AND ?${branchLimit("e.occurred_at")}
        )
        UNION ALL
        SELECT * FROM (
          SELECT
            'leave:' || visit_id AS id,
            '${WS_PRESENCE_LEAVE_EVENT}' AS eventType,
            'leave' AS eventKind,
            ended_at AS eventAt,
            site_id AS siteId,
            '' AS traceId,
            NULL AS receivedAt,
            NULL AS sequence,
            '' AS eventName,
            NULL AS eventDataJson,
            visit_id AS visitId,
            session_id AS sessionId,
            started_at AS startedAt,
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
            visitor_id AS visitorId,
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
            screen_width AS screenWidth,
            screen_height AS screenHeight,
            language,
            status,
            hidden_at AS hiddenAt,
            ended_at AS endedAt,
            finalized_at AS finalizedAt,
            duration_ms AS durationMs,
            duration_source AS durationSource,
            exit_reason AS exitReason,
            ended_at AS leaveAt,
            '' AS performanceVisitId,
            CASE
              WHEN perf_ttfb_ms IS NULL AND perf_fcp_ms IS NULL
                AND perf_lcp_ms IS NULL AND perf_cls IS NULL AND perf_inp_ms IS NULL
                THEN NULL
              ELSE json_object(
                'ttfb', perf_ttfb_ms,
                'fcp', perf_fcp_ms,
                'lcp', perf_lcp_ms,
                'cls', perf_cls,
                'inp', perf_inp_ms
              )
            END AS performance,
            '' AS visibilityState,
            latitude,
            longitude
          FROM buffered_visits v
          WHERE status NOT IN ('open', 'hidden_pending')
            AND ended_at IS NOT NULL
              AND ended_at BETWEEN ? AND ?${branchLimit("ended_at")}
          )
        ) merged_events
        ORDER BY eventAt DESC
               , CASE
                   WHEN eventType = '${WS_PRESENCE_LEAVE_EVENT}' THEN 0
                   ELSE 1
                 END DESC${outerLimitClause}
      ) top_events
    `,
    ...bindings,
  );
  return rows.map((row) => toRealtimePayload(hydratePreviousVisit(row)));
}
export function readActiveRealtimeVisits(
  context: Pick<SqlReader, "sqlAll">,
  cutoffMs: number,
): Array<Record<string, unknown>> {
  const rows = context.sqlAll<
    VisitRow & {
      lastActivityAt: number;
    }
  >(
    `
      SELECT
        visit_id AS visitId,
        status,
        site_id AS siteId,
        visitor_id AS visitorId,
        user_id AS userId,
        user_name AS userName,
        session_id AS sessionId,
        started_at AS startedAt,
        last_activity_at AS lastActivityAt,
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
        hidden_at AS hiddenAt,
        ended_at AS endedAt,
        finalized_at AS finalizedAt,
        duration_ms AS durationMs,
        duration_source AS durationSource,
        exit_reason AS exitReason,
        perf_ttfb_ms AS perfTtfbMs,
        perf_fcp_ms AS perfFcpMs,
        perf_lcp_ms AS perfLcpMs,
        perf_cls AS perfCls,
        perf_inp_ms AS perfInpMs
      FROM buffered_visits
      WHERE status = 'open'
        AND last_activity_at >= ?
      ORDER BY last_activity_at DESC, started_at DESC
    `,
    cutoffMs,
  );

  return rows.map((row) => toRealtimeVisitPayload(row));
}
export function readActiveRealtimeVisitorCount(
  context: Pick<SqlReader, "sqlAll">,
  cutoffMs: number,
): number {
  const row = context.sqlAll<{ activeNow: number }>(
    `
      SELECT COUNT(DISTINCT visitor_id) AS activeNow
      FROM buffered_visits
      WHERE status = 'open'
        AND last_activity_at >= ?
        AND visitor_id IS NOT NULL
    `,
    cutoffMs,
  )[0];
  return Number(row?.activeNow ?? 0);
}
const OMITTED_VIEW_BUCKET_MS = 60 * 1000;
export function readRecentRealtimeWindowStats(
  context: Pick<SqlReader, "sqlAll">,
  fromMs: number,
  toMs: number,
): { viewsLast30m: number; visitorsLast30m: number } {
  const row = context.sqlAll<{
    viewsLast30m: number;
    visitorsLast30m: number;
  }>(
    `
      SELECT
        COUNT(*) AS viewsLast30m,
        COUNT(DISTINCT visitor_id) AS visitorsLast30m
      FROM buffered_visits
      WHERE started_at BETWEEN ? AND ?
    `,
    fromMs,
    toMs,
  )[0];
  return {
    viewsLast30m: Number(row?.viewsLast30m ?? 0),
    visitorsLast30m: Number(row?.visitorsLast30m ?? 0),
  };
}
function readOmittedRealtimeViewBuckets(
  context: Pick<SqlReader, "sqlAll">,
  fromMs: number,
  beforeMs: number,
  boundaryMs: number,
  retainedViewsAtBoundary: number,
): Array<{ bucketAt: number; views: number }> {
  const buckets = new Map<number, number>();
  if (beforeMs > fromMs) {
    const rows = context.sqlAll<{ bucketAt: number; views: number }>(
      `
        SELECT
          (started_at / ${OMITTED_VIEW_BUCKET_MS}) * ${OMITTED_VIEW_BUCKET_MS} AS bucketAt,
          COUNT(*) AS views
        FROM buffered_visits
        WHERE started_at >= ?
          AND started_at < ?
        GROUP BY bucketAt
        ORDER BY bucketAt ASC
      `,
      fromMs,
      beforeMs,
    );
    for (const row of rows) {
      const views = Number(row.views ?? 0);
      if (views > 0) {
        buckets.set(Number(row.bucketAt), views);
      }
    }
  }

  if (boundaryMs >= fromMs) {
    const totalAtBoundary = Number(
      context.sqlAll<{ views: number }>(
        `
          SELECT COUNT(*) AS views
          FROM buffered_visits
          WHERE started_at = ?
        `,
        boundaryMs,
      )[0]?.views ?? 0,
    );
    const omittedAtBoundary = Math.max(
      0,
      totalAtBoundary - retainedViewsAtBoundary,
    );
    if (omittedAtBoundary > 0) {
      const boundaryBucket =
        Math.floor(boundaryMs / OMITTED_VIEW_BUCKET_MS) *
        OMITTED_VIEW_BUCKET_MS;
      buckets.set(
        boundaryBucket,
        (buckets.get(boundaryBucket) ?? 0) + omittedAtBoundary,
      );
    }
  }

  return Array.from(buckets.entries())
    .sort((left, right) => left[0] - right[0])
    .map(([bucketAt, views]) => ({ bucketAt, views }));
}
export async function pushInitialRealtimeSnapshot(
  context: RealtimeContext,
  socket: WebSocket,
): Promise<boolean> {
  try {
    const now = Date.now();
    const fromMs = Math.max(0, now - RECENT_EVENT_RETENTION_MS);
    const cutoffMs = now - ACTIVE_NOW_WINDOW_MS;
    const rawEvents = readRecentRealtimeEvents(
      context,
      fromMs,
      now,
      DEFAULT_REALTIME_EVENT_LIMIT + 1,
    );
    const eventsTruncated = rawEvents.length > DEFAULT_REALTIME_EVENT_LIMIT;
    const events = eventsTruncated
      ? rawEvents.slice(0, DEFAULT_REALTIME_EVENT_LIMIT)
      : rawEvents;
    const windowStats = readRecentRealtimeWindowStats(context, fromMs, now);
    let tailCutoffAt = now;
    let retainedViewsAtBoundary = 0;
    if (eventsTruncated) {
      for (const event of events) {
        const eventType = event.eventType;
        const eventAt = Number(event.eventAt);
        if (
          (eventType === "visit" || eventType === "pageview") &&
          Number.isFinite(eventAt)
        ) {
          if (eventAt < tailCutoffAt) {
            tailCutoffAt = eventAt;
            retainedViewsAtBoundary = 1;
          } else if (eventAt === tailCutoffAt) {
            retainedViewsAtBoundary += 1;
          }
        }
      }
    }
    const omittedViewBuckets = eventsTruncated
      ? readOmittedRealtimeViewBuckets(
          context,
          fromMs,
          tailCutoffAt,
          tailCutoffAt,
          retainedViewsAtBoundary,
        )
      : [];
    const visits = readActiveRealtimeVisits(context, cutoffMs);
    const activeNow = countActiveRealtimeVisitors(visits);

    socket.send(
      JSON.stringify({
        type: "snapshot",
        data: {
          activeNow,
          viewsLast30m: windowStats.viewsLast30m,
          visitorsLast30m: windowStats.visitorsLast30m,
          eventsTruncated,
          omittedViewBuckets,
          tailCutoffAt,
          snapshotWindowStartAt: fromMs,
          events,
          visits,
        },
      }),
    );
    return true;
  } catch {
    return false;
  }
}
export async function pushRealtimeRecordToSockets(
  sockets: Iterable<WebSocket>,
  record: RealtimeSnapshotRecord,
): Promise<void> {
  const activeSockets = [...sockets];
  if (activeSockets.length === 0) {
    return;
  }

  const payload = JSON.stringify({
    type: "event",
    data: toRealtimePayload(record),
  });
  const staleSockets: WebSocket[] = [];
  let sent = 0;

  for (const socket of activeSockets) {
    try {
      socket.send(payload);
      sent += 1;
    } catch {
      staleSockets.push(socket);
    }
  }

  for (const socket of staleSockets) {
    const maybeDelete = sockets as Iterable<WebSocket> & {
      delete?: (value: WebSocket) => boolean;
    };
    maybeDelete.delete?.(socket);
    try {
      socket.close();
    } catch {
      // no-op
    }
  }
  void sent;
}
function countActiveRealtimeVisitors(
  visits: readonly Record<string, unknown>[],
): number {
  const visitors = new Set<unknown>();
  for (const visit of visits) {
    const visitorId = visit.visitorId;
    if (visitorId !== null && visitorId !== undefined) {
      visitors.add(visitorId);
    }
  }
  return visitors.size;
}
export { countActiveRealtimeVisitors };
