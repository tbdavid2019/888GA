import type { Env } from "@/lib/edge/types";

import { createRemoteD1Database } from "./remote-d1";
import { createRemoteIngestNamespace } from "./remote-ingest";

export type DatabaseBackendMode = "cf" | "remote";
export type IngestBackendMode = "do" | "remote";

export interface ResolvedBackendConfig {
  readonly databaseMode: DatabaseBackendMode;
  readonly ingestMode: IngestBackendMode;
  readonly remoteUrl: string;
  readonly remoteToken: string;
}

const RESOLVED_ENV_MARKER = Symbol("888ga.resolved-backend-env");
const RESOLVED_ENV_CACHE = new WeakMap<
  Env,
  { readonly key: string; readonly resolved: Env }
>();

function trimmed(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Resolves dual-mode backend configuration (`cf`/`do` vs `remote`). */
export function resolveBackendConfig(
  env?: Partial<Env> | null,
): ResolvedBackendConfig {
  const source = env && typeof env === "object" ? env : {};
  const remoteUrl = trimmed(source.REMOTE_SQLITE_URL).replace(/\/+$/, "");
  const remoteToken = trimmed(source.REMOTE_SQLITE_TOKEN);
  const hasRemoteCredentials = Boolean(remoteUrl && remoteToken);

  const requestedDb = trimmed(source.DATABASE_BACKEND).toLowerCase();
  if (requestedDb && requestedDb !== "cf" && requestedDb !== "remote") {
    throw new Error(
      `Invalid DATABASE_BACKEND value "${requestedDb}". Expected "cf" or "remote".`,
    );
  }
  const databaseMode: DatabaseBackendMode =
    requestedDb === "cf"
      ? "cf"
      : requestedDb === "remote"
        ? "remote"
        : hasRemoteCredentials
          ? "remote"
          : "cf";

  const requestedIngest = trimmed(source.INGEST_BACKEND).toLowerCase();
  if (
    requestedIngest &&
    requestedIngest !== "do" &&
    requestedIngest !== "remote"
  ) {
    throw new Error(
      `Invalid INGEST_BACKEND value "${requestedIngest}". Expected "do" or "remote".`,
    );
  }
  const ingestMode: IngestBackendMode =
    requestedIngest === "do"
      ? "do"
      : requestedIngest === "remote"
        ? "remote"
        : hasRemoteCredentials
          ? "remote"
          : "do";

  if (
    (databaseMode === "remote" || ingestMode === "remote") &&
    !hasRemoteCredentials
  ) {
    throw new Error(
      "REMOTE_SQLITE_URL and REMOTE_SQLITE_TOKEN are required when remote backend mode is enabled.",
    );
  }

  return {
    databaseMode,
    ingestMode,
    remoteUrl,
    remoteToken,
  };
}

/**
 * Wraps `env` so `DB` and `INGEST_DO` point to the remote SQLite gateway when
 * configured, while leaving pure Cloudflare deployments untouched.
 */
export function resolveBackendEnv(env: Env): Env {
  if (!env || typeof env !== "object") {
    return env;
  }
  if ((env as Env & { [RESOLVED_ENV_MARKER]?: boolean })[RESOLVED_ENV_MARKER]) {
    return env;
  }

  const config = resolveBackendConfig(env);
  if (config.databaseMode === "cf" && config.ingestMode === "do") {
    return env;
  }

  const cacheKey = `${config.databaseMode}:${config.ingestMode}:${config.remoteUrl}:${config.remoteToken}:${trimmed(env.MAIN_SECRET)}:${trimmed(env.DAILY_SALT_SECRET)}`;
  const cached = RESOLVED_ENV_CACHE.get(env);
  if (cached && cached.key === cacheKey) {
    return cached.resolved;
  }

  const remoteDb =
    config.databaseMode === "remote"
      ? createRemoteD1Database({
          baseUrl: config.remoteUrl,
          token: config.remoteToken,
        })
      : null;

  const remoteIngest =
    config.ingestMode === "remote"
      ? createRemoteIngestNamespace({
          baseUrl: config.remoteUrl,
          token: config.remoteToken,
          env,
        })
      : null;

  const resolved = new Proxy(env, {
    get(target, property, receiver) {
      if (property === RESOLVED_ENV_MARKER) return true;
      if (property === "DB" && remoteDb) return remoteDb;
      if (property === "INGEST_DO" && remoteIngest) return remoteIngest;
      return Reflect.get(target, property, receiver);
    },
  }) as Env;

  RESOLVED_ENV_CACHE.set(env, { key: cacheKey, resolved });
  return resolved;
}
