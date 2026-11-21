import { createDatabaseRuntime } from "@/lib/db";
import type { Env } from "@/lib/edge/types";
import { clampString } from "@/lib/edge/utils";

export interface StoredPasskeyRecord {
  id: string;
  userId: string;
  credentialId: string;
  publicKeySpki: string;
  algorithm: number;
  counter: number;
  transportsJson: string;
  label: string;
  createdAt: number;
  lastUsedAt: number | null;
}

export interface PasskeyUserRecord {
  id: string;
  username: string;
  email: string;
  name: string | null;
  systemRole: string;
}

const ensuredDbs = new WeakSet<object>();

export async function ensurePasskeysTable(env: Env): Promise<void> {
  if (ensuredDbs.has(env.DB as unknown as object)) return;
  const db = createDatabaseRuntime(env.DB);
  await db.run({
    sql: `
      CREATE TABLE IF NOT EXISTS user_passkeys (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        credential_id TEXT NOT NULL UNIQUE,
        public_key_spki TEXT NOT NULL,
        algorithm INTEGER NOT NULL,
        counter INTEGER NOT NULL DEFAULT 0,
        transports_json TEXT NOT NULL DEFAULT '[]',
        label TEXT NOT NULL DEFAULT 'Passkey',
        created_at INTEGER NOT NULL DEFAULT (unixepoch()),
        last_used_at INTEGER,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      )
    `,
    bindings: [],
    tag: "auth.passkeys.ensure_table",
  });
  await db.run({
    sql: "CREATE INDEX IF NOT EXISTS idx_user_passkeys_user_id ON user_passkeys(user_id)",
    bindings: [],
    tag: "auth.passkeys.ensure_index",
  });
  await db.run({
    sql: `
      CREATE TABLE IF NOT EXISTS user_passkey_challenges (
        challenge TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL
      )
    `,
    bindings: [],
    tag: "auth.passkeys.ensure_challenges_table",
  });
  await db.run({
    sql: "CREATE INDEX IF NOT EXISTS idx_user_passkey_challenges_expires ON user_passkey_challenges(expires_at)",
    bindings: [],
    tag: "auth.passkeys.ensure_challenges_index",
  });
  ensuredDbs.add(env.DB as unknown as object);
}

/**
 * Atomically marks a WebAuthn challenge as consumed in D1 so it cannot be replayed.
 * Returns true if this is the first use, false if already used.
 */
export async function consumePasskeyChallenge(
  env: Env,
  challenge: string,
  expiresAt: number,
): Promise<boolean> {
  await ensurePasskeysTable(env);
  const db = createDatabaseRuntime(env.DB);
  // Best-effort cleanup of expired challenge records.
  await db
    .run({
      sql: "DELETE FROM user_passkey_challenges WHERE expires_at < unixepoch()",
      bindings: [],
      tag: "auth.passkeys.prune_challenges",
    })
    .catch(() => {});
  try {
    await db.run({
      sql: "INSERT INTO user_passkey_challenges (challenge, expires_at) VALUES (?, ?)",
      bindings: [challenge, expiresAt],
      tag: "auth.passkeys.consume_challenge",
    });
    return true;
  } catch {
    return false;
  }
}

export async function listUserPasskeys(
  env: Env,
  userId: string,
): Promise<StoredPasskeyRecord[]> {
  await ensurePasskeysTable(env);
  const result = await createDatabaseRuntime(env.DB).all<StoredPasskeyRecord>({
    sql: `
      SELECT
        id,
        user_id AS userId,
        credential_id AS credentialId,
        public_key_spki AS publicKeySpki,
        algorithm,
        counter,
        transports_json AS transportsJson,
        label,
        created_at AS createdAt,
        last_used_at AS lastUsedAt
      FROM user_passkeys
      WHERE user_id = ?
      ORDER BY created_at DESC
    `,
    bindings: [userId],
    tag: "auth.passkeys.list_by_user",
  });
  return result.results;
}

export async function findPasskeyWithUserByCredentialId(
  env: Env,
  credentialId: string,
): Promise<{ passkey: StoredPasskeyRecord; user: PasskeyUserRecord } | null> {
  await ensurePasskeysTable(env);
  const row = await createDatabaseRuntime(env.DB).first<{
    id: string;
    userId: string;
    credentialId: string;
    publicKeySpki: string;
    algorithm: number;
    counter: number;
    transportsJson: string;
    label: string;
    createdAt: number;
    lastUsedAt: number | null;
    username: string;
    email: string;
    name: string | null;
    systemRole: string;
  }>({
    sql: `
      SELECT
        p.id,
        p.user_id AS userId,
        p.credential_id AS credentialId,
        p.public_key_spki AS publicKeySpki,
        p.algorithm,
        p.counter,
        p.transports_json AS transportsJson,
        p.label,
        p.created_at AS createdAt,
        p.last_used_at AS lastUsedAt,
        u.username,
        u.email,
        u.name,
        u.system_role AS systemRole
      FROM user_passkeys p
      INNER JOIN users u ON u.id = p.user_id
      WHERE p.credential_id = ?
      LIMIT 1
    `,
    bindings: [credentialId],
    tag: "auth.passkeys.find_by_credential_id",
  });
  if (!row) return null;
  return {
    passkey: {
      id: row.id,
      userId: row.userId,
      credentialId: row.credentialId,
      publicKeySpki: row.publicKeySpki,
      algorithm: row.algorithm,
      counter: row.counter,
      transportsJson: row.transportsJson,
      label: row.label,
      createdAt: row.createdAt,
      lastUsedAt: row.lastUsedAt,
    },
    user: {
      id: row.userId,
      username: row.username,
      email: row.email,
      name: row.name,
      systemRole: row.systemRole,
    },
  };
}

export async function findUserPasskeysByIdentifier(
  env: Env,
  identifier: string,
): Promise<Array<{ credentialId: string; transportsJson: string }>> {
  await ensurePasskeysTable(env);
  const normalized = clampString(identifier.trim().toLowerCase(), 200);
  if (!normalized) return [];
  const result = await createDatabaseRuntime(env.DB).all<{
    credentialId: string;
    transportsJson: string;
  }>({
    sql: `
      SELECT
        p.credential_id AS credentialId,
        p.transports_json AS transportsJson
      FROM user_passkeys p
      INNER JOIN users u ON u.id = p.user_id
      WHERE lower(u.username) = ? OR lower(u.email) = ?
    `,
    bindings: [normalized, normalized],
    tag: "auth.passkeys.find_by_identifier",
  });
  return result.results;
}

export async function insertUserPasskey(
  env: Env,
  input: {
    id: string;
    userId: string;
    credentialId: string;
    publicKeySpki: string;
    algorithm: number;
    counter: number;
    transports: string[];
    label: string;
  },
): Promise<void> {
  await ensurePasskeysTable(env);
  await createDatabaseRuntime(env.DB).run({
    sql: `
      INSERT INTO user_passkeys (
        id, user_id, credential_id, public_key_spki, algorithm, counter, transports_json, label
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `,
    bindings: [
      input.id,
      input.userId,
      input.credentialId,
      input.publicKeySpki,
      input.algorithm,
      input.counter,
      JSON.stringify(input.transports),
      clampString(input.label.trim() || "Passkey", 80),
    ],
    tag: "auth.passkeys.insert",
  });
}

export async function updatePasskeyUsage(
  env: Env,
  passkeyId: string,
  newCounter: number,
): Promise<void> {
  await createDatabaseRuntime(env.DB).run({
    sql: `
      UPDATE user_passkeys
      SET counter = ?, last_used_at = unixepoch()
      WHERE id = ?
    `,
    bindings: [newCounter, passkeyId],
    tag: "auth.passkeys.update_usage",
  });
}

export async function deleteUserPasskey(
  env: Env,
  userId: string,
  passkeyId: string,
): Promise<boolean> {
  await ensurePasskeysTable(env);
  const res = await createDatabaseRuntime(env.DB).run({
    sql: "DELETE FROM user_passkeys WHERE id = ? AND user_id = ?",
    bindings: [passkeyId, userId],
    tag: "auth.passkeys.delete",
  });
  return (res.meta?.changes ?? 0) > 0;
}
