import type { DatabaseSync, SQLInputValue } from "node:sqlite";

export type SerializedSqlBinding =
  string | number | boolean | null | { readonly __b64: string };

export interface RemoteD1QueryRequest {
  readonly sql: string;
  readonly bindings?: readonly unknown[];
  readonly mode: "all" | "first" | "run" | "raw";
  readonly columnName?: string;
  readonly columnNames?: boolean;
}

export interface RemoteD1BatchRequest {
  readonly statements: ReadonlyArray<{
    readonly sql: string;
    readonly bindings?: readonly unknown[];
  }>;
}

export interface RemoteD1ExecRequest {
  readonly sql: string;
}

type PreparedColumnsLike = {
  columns?: () => ReadonlyArray<{ name?: string | null }>;
  all: (...params: SQLInputValue[]) => Record<string, unknown>[];
  run: (...params: SQLInputValue[]) => {
    changes?: number | bigint;
    lastInsertRowid?: number | bigint;
  };
};

export function decodeSqlBinding(value: unknown): SQLInputValue {
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "bigint"
  ) {
    return value;
  }
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (
    typeof value === "object" &&
    value !== null &&
    "__b64" in value &&
    typeof (value as { __b64?: unknown }).__b64 === "string"
  ) {
    return new Uint8Array(
      Buffer.from((value as { __b64: string }).__b64, "base64"),
    );
  }
  return String(value);
}

function toJsonSafeValue(value: unknown): unknown {
  if (typeof value === "bigint") {
    const num = Number(value);
    return Number.isSafeInteger(num) ? num : value.toString();
  }
  if (value instanceof Uint8Array) {
    return Array.from(value);
  }
  return value;
}

function normalizeRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    out[key] = toJsonSafeValue(value);
  }
  return out;
}

function statementReturnsRows(
  statement: PreparedColumnsLike,
  sql: string,
): { returnsRows: boolean; columnNames: string[] } {
  if (typeof statement.columns === "function") {
    const cols = statement.columns();
    if (cols.length > 0) {
      return {
        returnsRows: true,
        columnNames: cols.map((col, idx) => col.name || `col_${idx}`),
      };
    }
    return { returnsRows: false, columnNames: [] };
  }
  const normalized = sql.trimStart().toUpperCase();
  const returnsRows =
    normalized.startsWith("SELECT") ||
    normalized.startsWith("PRAGMA") ||
    normalized.startsWith("WITH") ||
    normalized.startsWith("EXPLAIN") ||
    /\bRETURNING\b/i.test(sql);
  return { returnsRows, columnNames: [] };
}

function buildD1Meta(
  durationMs: number,
  changes: number,
  lastRowId: number,
  rowsRead: number,
  rowsWritten: number,
): D1Meta & Record<string, unknown> {
  return {
    duration: durationMs,
    size_after: 0,
    rows_read: rowsRead,
    rows_written: rowsWritten,
    last_row_id: lastRowId,
    changed_db: changes > 0,
    changes,
    served_by_primary: true,
    timings: {
      sql_duration_ms: Math.max(0, Math.round(durationMs)),
    },
  };
}

function runStatementOnDb(
  db: DatabaseSync,
  sql: string,
  rawBindings: readonly unknown[] = [],
  mode: "all" | "first" | "run" | "raw",
  options?: { columnName?: string; columnNames?: boolean },
): D1Result<Record<string, unknown>> | { row: unknown } | { rows: unknown[] } {
  const startedAt = performance.now();
  const statement = db.prepare(sql) as unknown as PreparedColumnsLike;
  const bindings = rawBindings.map(decodeSqlBinding);
  const { returnsRows, columnNames } = statementReturnsRows(statement, sql);

  if (!returnsRows) {
    const runResult = statement.run(...bindings);
    const changes = Number(runResult.changes ?? 0);
    const lastRowId = Number(runResult.lastInsertRowid ?? 0);
    const durationMs = performance.now() - startedAt;
    if (mode === "first") return { row: null };
    if (mode === "raw") return { rows: [] };
    return {
      success: true,
      results: [],
      meta: buildD1Meta(durationMs, changes, lastRowId, 0, changes),
    };
  }

  const rawRows = statement.all(...bindings);
  const results = rawRows.map(normalizeRow);
  const durationMs = performance.now() - startedAt;
  const isPureRead =
    sql.trimStart().toUpperCase().startsWith("SELECT") ||
    sql.trimStart().toUpperCase().startsWith("PRAGMA") ||
    sql.trimStart().toUpperCase().startsWith("WITH") ||
    sql.trimStart().toUpperCase().startsWith("EXPLAIN");
  const rowsRead = results.length;
  const rowsWritten = isPureRead ? 0 : results.length;

  if (mode === "first") {
    const firstRow = results[0] ?? null;
    if (!firstRow) return { row: null };
    if (options?.columnName !== undefined) {
      return {
        row:
          options.columnName in firstRow ? firstRow[options.columnName] : null,
      };
    }
    return { row: firstRow };
  }

  if (mode === "raw") {
    const cols =
      columnNames.length > 0
        ? columnNames
        : results[0]
          ? Object.keys(results[0])
          : [];
    const tupleRows = results.map((row) => cols.map((col) => row[col] ?? null));
    if (options?.columnNames) {
      return { rows: cols.length > 0 ? [cols, ...tupleRows] : [] };
    }
    return { rows: tupleRows };
  }

  return {
    success: true,
    results,
    meta: buildD1Meta(durationMs, 0, 0, rowsRead, rowsWritten),
  };
}

/** Executes a single prepared SQLite statement for the `/v1/d1/query` endpoint. */
export function executeRemoteD1Query(
  db: DatabaseSync,
  payload: RemoteD1QueryRequest,
): unknown {
  return runStatementOnDb(
    db,
    payload.sql,
    payload.bindings ?? [],
    payload.mode,
    {
      columnName: payload.columnName,
      columnNames: payload.columnNames,
    },
  );
}

/** Executes multiple statements atomically inside a SQLite transaction. */
export function executeRemoteD1Batch(
  db: DatabaseSync,
  payload: RemoteD1BatchRequest,
): { readonly results: D1Result<Record<string, unknown>>[] } {
  const results: D1Result<Record<string, unknown>>[] = [];
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const item of payload.statements) {
      const outcome = runStatementOnDb(
        db,
        item.sql,
        item.bindings ?? [],
        "all",
      ) as D1Result<Record<string, unknown>>;
      results.push(outcome);
    }
    db.exec("COMMIT");
    return { results };
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Ignore rollback errors if no transaction remains active.
    }
    throw error;
  }
}

/** Executes a multi-statement SQL script for the `/v1/d1/exec` endpoint. */
export function executeRemoteD1Exec(
  db: DatabaseSync,
  payload: RemoteD1ExecRequest,
): D1ExecResult {
  const startedAt = performance.now();
  db.exec(payload.sql);
  const statementEstimate = payload.sql
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean).length;
  return {
    count: statementEstimate,
    duration: performance.now() - startedAt,
  };
}

class NodeD1PreparedStatement implements D1PreparedStatement {
  constructor(
    private readonly db: DatabaseSync,
    readonly sql: string,
    readonly bindings: readonly unknown[] = [],
  ) {}

  bind(...values: unknown[]): D1PreparedStatement {
    return new NodeD1PreparedStatement(this.db, this.sql, values);
  }

  async first<T = Record<string, unknown>>(
    colName?: string,
  ): Promise<T | null> {
    const out = runStatementOnDb(this.db, this.sql, this.bindings, "first", {
      columnName: colName,
    }) as { row: T | null };
    return out.row ?? null;
  }

  async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return runStatementOnDb(
      this.db,
      this.sql,
      this.bindings,
      "run",
    ) as unknown as D1Result<T>;
  }

  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return runStatementOnDb(
      this.db,
      this.sql,
      this.bindings,
      "all",
    ) as unknown as D1Result<T>;
  }

  async raw<T = unknown[]>(options: {
    columnNames: true;
  }): Promise<[string[], ...T[]]>;
  async raw<T = unknown[]>(options?: { columnNames?: false }): Promise<T[]>;
  async raw<T = unknown[]>(options?: {
    columnNames?: boolean;
  }): Promise<T[] | [string[], ...T[]]> {
    const out = runStatementOnDb(this.db, this.sql, this.bindings, "raw", {
      columnNames: Boolean(options?.columnNames),
    }) as { rows: T[] | [string[], ...T[]] };
    return out.rows;
  }
}

/** Creates an in-process `D1Database` wrapper around `node:sqlite`. */
export function createNodeD1Database(db: DatabaseSync): D1Database {
  const prepare = (query: string): D1PreparedStatement =>
    new NodeD1PreparedStatement(db, query);

  const batch = async <T = unknown>(
    statements: D1PreparedStatement[],
  ): Promise<D1Result<T>[]> => {
    if (statements.length === 0) return [];
    const items = statements.map((statement) => {
      if (!(statement instanceof NodeD1PreparedStatement)) {
        throw new Error(
          "Node D1 batch received an incompatible prepared statement.",
        );
      }
      return { sql: statement.sql, bindings: statement.bindings };
    });
    return executeRemoteD1Batch(db, { statements: items })
      .results as unknown as D1Result<T>[];
  };

  const exec = async (query: string): Promise<D1ExecResult> =>
    executeRemoteD1Exec(db, { sql: query });

  const withSession = (): D1DatabaseSession => ({
    prepare,
    batch,
    getBookmark: () => null,
  });

  const dump = (): Promise<ArrayBuffer> =>
    Promise.reject(new Error("Node D1 shim does not implement dump()."));

  return {
    prepare,
    batch,
    exec,
    withSession,
    dump,
  };
}
