import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, statSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { Env } from "@/lib/edge/types";

import {
  executeRemoteD1Batch,
  executeRemoteD1Exec,
  executeRemoteD1Query,
  type RemoteD1BatchRequest,
  type RemoteD1ExecRequest,
  type RemoteD1QueryRequest,
} from "./d1-shim";
import { type DoRequestOverrides, GatewayDoHost } from "./do-host";
import { upgradeGatewayWebSocket } from "./ws-server";

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || "127.0.0.1";
const DATA_DIR = path.resolve(process.env.DATA_DIR || "./data");
const TOKEN = (process.env.REMOTE_SQLITE_TOKEN || "").trim();
const MAX_BODY_BYTES = 16 * 1024 * 1024;

if (!TOKEN) {
  console.error("REMOTE_SQLITE_TOKEN must be set before starting gateway.");
  process.exit(1);
}

mkdirSync(DATA_DIR, { recursive: true });
const MAIN_DB_PATH = path.join(DATA_DIR, "main.sqlite");
const mainDb = new DatabaseSync(MAIN_DB_PATH);
mainDb.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA busy_timeout = 5000;
  PRAGMA foreign_keys = ON;
  PRAGMA temp_store = MEMORY;
`);

const baseEnv: Partial<Env> = {
  MAIN_SECRET: process.env.MAIN_SECRET,
  DAILY_SALT_SECRET: process.env.DAILY_SALT_SECRET,
  VISITOR_DAILY_SALT_DERIVED: process.env.VISITOR_DAILY_SALT_DERIVED,
  SESSION_WINDOW_MINUTES: process.env.SESSION_WINDOW_MINUTES,
  GA888_E2E: process.env.GA888_E2E,
};

const doHost = new GatewayDoHost(DATA_DIR, mainDb, baseEnv);
const restoredSites = doHost.restorePendingAlarms();

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

const TOKEN_DIGEST = createHash("sha256").update(TOKEN, "utf8").digest();

function isAuthorized(headerValue: string | string[] | undefined): boolean {
  const raw = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  if (!raw || !raw.startsWith("Bearer ")) return false;
  const candidate = raw.slice("Bearer ".length).trim();
  const candidateDigest = createHash("sha256")
    .update(candidate, "utf8")
    .digest();
  return timingSafeEqual(TOKEN_DIGEST, candidateDigest);
}

function writeJson(
  res: http.ServerResponse,
  status: number,
  payload: unknown,
): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

async function readBody(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      req.resume();
      throw new HttpError(413, "Request body exceeds 16 MiB limit.");
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

async function readJsonBody<T>(req: http.IncomingMessage): Promise<T> {
  const bytes = await readBody(req);
  return JSON.parse(new TextDecoder().decode(bytes)) as T;
}

function headerString(
  headers: http.IncomingHttpHeaders,
  name: string,
): string | undefined {
  const value = headers[name];
  if (Array.isArray(value)) return value[0];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

const VALID_SITE_KEY_RE = /^[\w.:-]{1,128}$/;

function extractDoRoute(
  pathname: string,
): { siteKey: string; subpath: string } | null {
  if (!pathname.startsWith("/v1/do/")) return null;
  const rest = pathname.slice("/v1/do/".length);
  const slashIndex = rest.indexOf("/");
  if (slashIndex <= 0) return null;
  const rawSiteKey = rest.slice(0, slashIndex);
  const subpath = rest.slice(slashIndex) || "/";
  let siteKey: string;
  try {
    siteKey = decodeURIComponent(rawSiteKey);
  } catch {
    throw new HttpError(400, "Invalid siteKey encoding");
  }
  if (!VALID_SITE_KEY_RE.test(siteKey)) {
    throw new HttpError(400, "Invalid siteKey format");
  }
  return {
    siteKey,
    subpath,
  };
}

function doOverridesFromHeaders(
  headers: http.IncomingHttpHeaders,
): DoRequestOverrides {
  return {
    visitorDailySalt: headerString(headers, "x-888ga-visitor-salt"),
    sessionWindowMinutes: headerString(
      headers,
      "x-888ga-session-window-minutes",
    ),
    e2e: headerString(headers, "x-888ga-e2e"),
  };
}

async function handleHttpRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  const url = new URL(req.url || "/", "http://127.0.0.1");

  if (req.method === "GET" && url.pathname === "/health") {
    try {
      mainDb.prepare("SELECT 1").get();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      writeJson(res, 503, { ok: false, error: message });
      return;
    }
    const mainDbSize = existsSync(MAIN_DB_PATH)
      ? statSync(MAIN_DB_PATH).size
      : 0;
    writeJson(res, 200, {
      ok: true,
      mode: "sqlite-gateway",
      activeSites: doHost.activeCount(),
      restoredSites,
      mainDbBytes: mainDbSize,
    });
    return;
  }

  if (!isAuthorized(req.headers.authorization)) {
    writeJson(res, 401, { ok: false, error: "Unauthorized" });
    return;
  }

  try {
    if (req.method === "POST" && url.pathname === "/v1/d1/query") {
      const body = await readJsonBody<RemoteD1QueryRequest>(req);
      writeJson(res, 200, executeRemoteD1Query(mainDb, body));
      return;
    }

    if (req.method === "POST" && url.pathname === "/v1/d1/batch") {
      const body = await readJsonBody<RemoteD1BatchRequest>(req);
      writeJson(res, 200, executeRemoteD1Batch(mainDb, body));
      return;
    }

    if (req.method === "POST" && url.pathname === "/v1/d1/exec") {
      const body = await readJsonBody<RemoteD1ExecRequest>(req);
      writeJson(res, 200, executeRemoteD1Exec(mainDb, body));
      return;
    }

    if (req.method === "POST" && url.pathname === "/v1/admin/backup") {
      const backupsDir = path.join(DATA_DIR, "backups");
      mkdirSync(backupsDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const suffix = Buffer.from(randomBytes(4)).toString("hex");
      const destination = path.join(
        backupsDir,
        `main-${stamp}-${suffix}.sqlite`,
      );
      mainDb.prepare("VACUUM INTO ?").run(destination);
      const sizeBytes = statSync(destination).size;
      writeJson(res, 200, { ok: true, path: destination, sizeBytes });
      return;
    }

    const doRoute = extractDoRoute(url.pathname);
    if (doRoute) {
      const runtime = doHost.getRuntime(doRoute.siteKey);
      const body =
        req.method === "GET" || req.method === "HEAD"
          ? undefined
          : await readBody(req);
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (value === undefined) continue;
        headers.set(key, Array.isArray(value) ? value.join(", ") : value);
      }
      const response = await runtime.fetch(
        new Request(`https://ingest.internal${doRoute.subpath}${url.search}`, {
          method: req.method,
          headers,
          body: body ? new Uint8Array(body) : undefined,
        }),
        doOverridesFromHeaders(req.headers),
      );
      const responseBuffer = Buffer.from(await response.arrayBuffer());
      const outHeaders: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        outHeaders[key] = value;
      });
      res.writeHead(response.status, outHeaders);
      res.end(responseBuffer);
      return;
    }

    writeJson(res, 404, { ok: false, error: "Not found" });
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 500;
    const message = error instanceof Error ? error.message : String(error);
    if (!res.headersSent) {
      writeJson(res, status, { ok: false, error: message });
    }
  }
}

const server = http.createServer((req, res) => {
  void handleHttpRequest(req, res).catch((error) => {
    const status = error instanceof HttpError ? error.status : 500;
    const message = error instanceof Error ? error.message : String(error);
    if (!res.headersSent) {
      writeJson(res, status, { ok: false, error: message });
    }
  });
});

server.on("upgrade", (req, socket) => {
  socket.on("error", () => {
    // Prevent unhandled socket errors from crashing the gateway process.
  });
  let url: URL;
  let doRoute: { siteKey: string; subpath: string } | null;
  try {
    url = new URL(req.url || "/", "http://127.0.0.1");
    if (!isAuthorized(req.headers.authorization)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    doRoute = extractDoRoute(url.pathname);
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 400;
    const label = status === 400 ? "400 Bad Request" : `${status} Error`;
    socket.write(`HTTP/1.1 ${label}\r\n\r\n`);
    socket.destroy();
    return;
  }
  if (!doRoute || doRoute.subpath !== "/ws") {
    socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
    socket.destroy();
    return;
  }
  const ws = upgradeGatewayWebSocket(req, socket);
  if (!ws) return;
  const runtime = doHost.getRuntime(doRoute.siteKey);
  void runtime
    .handleWebSocket(
      new URL(`https://ingest.internal/ws${url.search}`),
      ws,
      doOverridesFromHeaders(req.headers),
    )
    .catch((error) => {
      console.error("[gateway] websocket upgrade error:", error);
      ws.close(1011, "Internal error");
    });
});

let shuttingDown = false;
function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[gateway] received ${signal}, shutting down cleanly...`);
  const forceTimer = setTimeout(() => {
    try {
      doHost.closeAll();
      mainDb.close();
    } catch {
      // Best-effort DB close before forced exit.
    }
    process.exit(0);
  }, 5_000);
  forceTimer.unref?.();
  doHost.closeAll();
  server.closeIdleConnections?.();
  server.close(() => {
    clearTimeout(forceTimer);
    try {
      mainDb.close();
    } catch {
      // Ignore already-closed DB errors.
    }
    process.exit(0);
  });
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

server.listen(PORT, HOST, () => {
  console.log(
    `[888ga-sqlite-gateway] listening on http://${HOST}:${PORT} (dataDir=${DATA_DIR}, restored=${restoredSites})`,
  );
});
