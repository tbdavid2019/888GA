import type { Env } from "@/lib/edge/types";
import { resolveSessionWindowMinutes } from "@/lib/edge/utils";
import { visitorDailySaltSecret } from "@/lib/secrets";

export interface RemoteIngestConfig {
  readonly baseUrl: string;
  readonly token: string;
  readonly env: Env;
}

const DO_SITE_KEY_BY_ID = new WeakMap<DurableObjectId, string>();
const HOP_HEADERS_FOR_STANDARD_FETCH = new Set([
  "host",
  "content-length",
  "connection",
  "keep-alive",
  "transfer-encoding",
]);
const HOP_HEADERS_FOR_WEBSOCKET_FETCH = new Set([
  "host",
  "content-length",
  "keep-alive",
  "transfer-encoding",
]);

function createRemoteDoId(name: string): DurableObjectId {
  const id = {
    name,
    toString: () => name,
    equals: (other: DurableObjectId) => other.toString() === name,
  } as DurableObjectId;
  DO_SITE_KEY_BY_ID.set(id, name);
  return id;
}

function siteKeyForDoId(id: DurableObjectId): string {
  const mapped = DO_SITE_KEY_BY_ID.get(id);
  if (mapped) return mapped;
  return id.name || id.toString();
}

function toTargetRequestUrl(
  baseUrl: string,
  siteKey: string,
  input: RequestInfo | URL,
): URL {
  const sourceUrl =
    typeof input === "string"
      ? new URL(input, "https://ingest.internal")
      : input instanceof URL
        ? input
        : new URL(input.url, "https://ingest.internal");
  const base = new URL(baseUrl);
  const expectedPrefix = `${base.pathname.replace(/\/+$/, "")}/v1/do/${encodeURIComponent(siteKey)}/`;
  const targetUrl = new URL(
    `${baseUrl}/v1/do/${encodeURIComponent(siteKey)}${sourceUrl.pathname}${sourceUrl.search}`,
  );
  if (!targetUrl.pathname.startsWith(expectedPrefix)) {
    throw new Error("Invalid remote Durable Object request path.");
  }
  return targetUrl;
}

function cloneForwardHeaders(
  sourceHeaders: Headers,
  isWebSocket: boolean,
): Headers {
  const blocked = isWebSocket
    ? HOP_HEADERS_FOR_WEBSOCKET_FETCH
    : HOP_HEADERS_FOR_STANDARD_FETCH;
  const headers = new Headers();
  sourceHeaders.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (blocked.has(lower) || lower.startsWith("x-888ga-")) return;
    headers.set(key, value);
  });
  return headers;
}

const REMOTE_INGEST_TIMEOUT_MS = 30_000;

function withDefaultTimeout(
  signal?: AbortSignal | null,
): AbortSignal | undefined {
  if (signal) return signal;
  return typeof AbortSignal !== "undefined" &&
    typeof AbortSignal.timeout === "function"
    ? AbortSignal.timeout(REMOTE_INGEST_TIMEOUT_MS)
    : undefined;
}

async function applyGatewayHeaders(
  headers: Headers,
  config: RemoteIngestConfig,
): Promise<void> {
  headers.set("authorization", `Bearer ${config.token}`);
  const visitorSalt = await visitorDailySaltSecret(config.env);
  if (visitorSalt) {
    headers.set("x-888ga-visitor-salt", visitorSalt);
  }
  headers.set(
    "x-888ga-session-window-minutes",
    String(resolveSessionWindowMinutes(config.env)),
  );
  if (config.env.GA888_E2E === "1") {
    headers.set("x-888ga-e2e", "1");
  }
}

/**
 * Creates a DurableObjectNamespace proxy forwarding ingest, realtime, and
 * WebSocket upgrade requests to the external SQLite gateway over HTTPS/WSS.
 */
export function createRemoteIngestNamespace(
  config: RemoteIngestConfig,
): DurableObjectNamespace {
  const baseUrl = config.baseUrl.replace(/\/+$/, "");
  const normalizedConfig: RemoteIngestConfig = {
    ...config,
    baseUrl,
  };

  return {
    idFromName: (name: string) => createRemoteDoId(name),
    idFromString: (id: string) => createRemoteDoId(id),
    newUniqueId: () => createRemoteDoId(crypto.randomUUID()),
    jurisdiction: () => createRemoteIngestNamespace(normalizedConfig),
    get: (id: DurableObjectId) => {
      const siteKey = siteKeyForDoId(id);
      return {
        id,
        name: siteKey,
        fetch: async (
          input: RequestInfo | URL,
          init?: RequestInit,
        ): Promise<Response> => {
          const request =
            input instanceof Request
              ? init
                ? new Request(input, init)
                : input
              : null;
          const requestUrl = request ? request.url : input;
          const method = request ? request.method : init?.method || "GET";
          const sourceHeaders = new Headers(
            request ? request.headers : init?.headers,
          );
          const signal = request ? request.signal : init?.signal;
          const targetUrl = toTargetRequestUrl(baseUrl, siteKey, requestUrl);
          const isWebSocket =
            (sourceHeaders.get("upgrade") || "").toLowerCase() === "websocket";
          const headers = cloneForwardHeaders(sourceHeaders, isWebSocket);
          await applyGatewayHeaders(headers, normalizedConfig);

          if (isWebSocket) {
            return fetch(targetUrl.toString(), {
              method: "GET",
              headers,
              signal,
            });
          }

          const hasBody = method !== "GET" && method !== "HEAD";
          const body = hasBody
            ? request
              ? await request.arrayBuffer()
              : init?.body
            : undefined;
          return fetch(targetUrl.toString(), {
            method,
            headers,
            body,
            signal: withDefaultTimeout(signal),
          });
        },
      } as unknown as DurableObjectStub;
    },
  } as unknown as DurableObjectNamespace;
}
