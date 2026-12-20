export interface RemoteD1Config {
  readonly baseUrl: string;
  readonly token: string;
}

type SerializedBinding =
  | string
  | number
  | boolean
  | null
  | { readonly __b64: string }
  | { readonly __bigint: string };

const REMOTE_D1_TIMEOUT_MS = 30_000;

interface RemoteD1ErrorPayload {
  error?: string;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(
      ...bytes.subarray(offset, offset + chunkSize),
    );
  }
  return btoa(binary);
}

function serializeBinding(value: unknown): SerializedBinding {
  if (value === null || value === undefined) return null;
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (typeof value === "bigint") {
    return { __bigint: value.toString() };
  }
  if (value instanceof ArrayBuffer) {
    return { __b64: bytesToBase64(new Uint8Array(value)) };
  }
  if (ArrayBuffer.isView(value)) {
    return {
      __b64: bytesToBase64(
        new Uint8Array(value.buffer, value.byteOffset, value.byteLength),
      ),
    };
  }
  return String(value);
}

async function postRemoteD1<T>(
  config: RemoteD1Config,
  path: string,
  body: unknown,
): Promise<T> {
  const signal =
    typeof AbortSignal !== "undefined" &&
    typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(REMOTE_D1_TIMEOUT_MS)
      : undefined;
  const response = await fetch(`${config.baseUrl}${path}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${config.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
    signal,
  });
  const text = await response.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(
        `Remote SQLite ${path} returned non-JSON HTTP ${response.status}`,
      );
    }
  }
  if (!response.ok) {
    const message =
      parsed && typeof parsed === "object" && "error" in parsed
        ? String((parsed as RemoteD1ErrorPayload).error || "")
        : "";
    throw new Error(
      message || `Remote SQLite ${path} failed with HTTP ${response.status}`,
    );
  }
  return parsed as T;
}

class RemoteD1PreparedStatement implements D1PreparedStatement {
  constructor(
    private readonly config: RemoteD1Config,
    readonly sql: string,
    readonly bindings: readonly SerializedBinding[] = [],
  ) {}

  bind(...values: unknown[]): D1PreparedStatement {
    return new RemoteD1PreparedStatement(
      this.config,
      this.sql,
      values.map(serializeBinding),
    );
  }

  async first<T = Record<string, unknown>>(
    colName?: string,
  ): Promise<T | null> {
    const payload = await postRemoteD1<{ row: T | null }>(
      this.config,
      "/v1/d1/query",
      {
        sql: this.sql,
        bindings: this.bindings,
        mode: "first",
        ...(colName !== undefined ? { columnName: colName } : {}),
      },
    );
    return payload.row ?? null;
  }

  async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return postRemoteD1<D1Result<T>>(this.config, "/v1/d1/query", {
      sql: this.sql,
      bindings: this.bindings,
      mode: "run",
    });
  }

  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return postRemoteD1<D1Result<T>>(this.config, "/v1/d1/query", {
      sql: this.sql,
      bindings: this.bindings,
      mode: "all",
    });
  }

  async raw<T = unknown[]>(options: {
    columnNames: true;
  }): Promise<[string[], ...T[]]>;
  async raw<T = unknown[]>(options?: { columnNames?: false }): Promise<T[]>;
  async raw<T = unknown[]>(options?: {
    columnNames?: boolean;
  }): Promise<T[] | [string[], ...T[]]> {
    const payload = await postRemoteD1<{ rows: T[] | [string[], ...T[]] }>(
      this.config,
      "/v1/d1/query",
      {
        sql: this.sql,
        bindings: this.bindings,
        mode: "raw",
        columnNames: Boolean(options?.columnNames),
      },
    );
    return payload.rows;
  }
}

function unwrapStatement(
  statement: D1PreparedStatement,
): RemoteD1PreparedStatement {
  if (statement instanceof RemoteD1PreparedStatement) {
    return statement;
  }
  throw new Error(
    "Remote D1 batch received a statement from an incompatible D1 client.",
  );
}

/** Creates a D1-compatible client backed by the remote SQLite HTTP gateway. */
export function createRemoteD1Database(config: RemoteD1Config): D1Database {
  const baseUrl = config.baseUrl.replace(/\/+$/, "");
  const normalizedConfig: RemoteD1Config = {
    baseUrl,
    token: config.token,
  };

  const prepare = (query: string): D1PreparedStatement =>
    new RemoteD1PreparedStatement(normalizedConfig, query);

  const batch = async <T = unknown>(
    statements: D1PreparedStatement[],
  ): Promise<D1Result<T>[]> => {
    if (statements.length === 0) return [];
    const payload = await postRemoteD1<{ results: D1Result<T>[] }>(
      normalizedConfig,
      "/v1/d1/batch",
      {
        statements: statements.map((statement) => {
          const remote = unwrapStatement(statement);
          return {
            sql: remote.sql,
            bindings: remote.bindings,
          };
        }),
      },
    );
    return payload.results;
  };

  const exec = async (query: string): Promise<D1ExecResult> =>
    postRemoteD1<D1ExecResult>(normalizedConfig, "/v1/d1/exec", {
      sql: query,
    });

  const withSession = (): D1DatabaseSession => ({
    prepare,
    batch,
    getBookmark: () => null,
  });

  const dump = (): Promise<ArrayBuffer> =>
    Promise.reject(
      new Error("D1Database.dump() is not supported in remote SQLite mode."),
    );

  return {
    prepare,
    batch,
    exec,
    withSession,
    dump,
  };
}
