// @vitest-environment node

import type { DatabaseSync } from "node:sqlite";

import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createMigratedDatabase } from "@/../scripts/schema/database";
import { createSqliteD1Database } from "@/lib/db/__tests__/sqlite-d1";
import {
  base64UrlDecode,
  base64UrlEncode,
  createPasskeyChallengeToken,
  resolveRpContext,
  verifyPasskeyAuthentication,
  verifyPasskeyChallengeToken,
  verifyPasskeyRegistration,
} from "@/lib/edge/auth/passkey";
import {
  consumePasskeyChallenge,
  deleteUserPasskey,
  ensurePasskeysTable,
  findPasskeyWithUserByCredentialId,
  findUserPasskeysByIdentifier,
  insertUserPasskey,
  listUserPasskeys,
  updatePasskeyUsage,
} from "@/lib/edge/auth/passkey-store";
import type { EdgeSessionClaims } from "@/lib/edge/auth/session-auth";
import type { Env } from "@/lib/edge/types";
import { privatePasskeyRoutes } from "@/lib/hono/routes/private/passkey";
import { publicPasskeyRoutes } from "@/lib/hono/routes/public/passkey";
import type { AppEnv } from "@/lib/hono/types";

const databases = new Set<DatabaseSync>();
const textEncoder = new TextEncoder();

afterEach(() => {
  vi.useRealTimers();
  for (const db of databases) db.close();
  databases.clear();
});

function createTestEnv(): { env: Env; db: DatabaseSync } {
  const db = createMigratedDatabase();
  databases.add(db);
  db.prepare(
    "INSERT INTO users (id, username, email, name, system_role) VALUES (?, ?, ?, ?, ?)",
  ).run("user-1", "alice", "alice@example.test", "Alice", "admin");
  const env = {
    DB: createSqliteD1Database(db),
    DAILY_SALT_SECRET: "test-daily-salt-secret",
    MAIN_SECRET: "test-main-secret-for-passkeys",
  } as unknown as Env;
  return { env, db };
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function cborHeader(major: number, value: number): Uint8Array {
  const prefix = major << 5;
  if (value < 24) return new Uint8Array([prefix | value]);
  if (value < 256) return new Uint8Array([prefix | 24, value]);
  if (value < 65536) {
    return new Uint8Array([prefix | 25, (value >> 8) & 0xff, value & 0xff]);
  }
  return new Uint8Array([
    prefix | 26,
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  ]);
}

function cborEncode(value: unknown): Uint8Array {
  if (typeof value === "number") {
    return value >= 0 ? cborHeader(0, value) : cborHeader(1, -1 - value);
  }
  if (value instanceof Uint8Array) {
    return concat(cborHeader(2, value.length), value);
  }
  if (typeof value === "string") {
    const bytes = textEncoder.encode(value);
    return concat(cborHeader(3, bytes.length), bytes);
  }
  if (Array.isArray(value)) {
    return concat(cborHeader(4, value.length), ...value.map(cborEncode));
  }
  if (value instanceof Map) {
    const entries: Uint8Array[] = [cborHeader(5, value.size)];
    for (const [k, v] of value.entries()) {
      entries.push(cborEncode(k), cborEncode(v));
    }
    return concat(...entries);
  }
  if (value === false) return new Uint8Array([(7 << 5) | 20]);
  if (value === true) return new Uint8Array([(7 << 5) | 21]);
  if (value === null) return new Uint8Array([(7 << 5) | 22]);
  throw new Error("Unsupported test CBOR type");
}

function rawEcdsaToDer(raw: Uint8Array, useLongForm = false): Uint8Array {
  const encodeInt = (bytes: Uint8Array): Uint8Array => {
    let start = 0;
    while (start < bytes.length - 1 && bytes[start] === 0) start += 1;
    const trimmed = bytes.slice(start);
    const body =
      (trimmed[0] & 0x80) !== 0
        ? concat(new Uint8Array([0]), trimmed)
        : trimmed;
    return concat(new Uint8Array([0x02, body.length]), body);
  };
  const r = encodeInt(raw.slice(0, 32));
  const s = encodeInt(raw.slice(32, 64));
  const seq = concat(r, s);
  const lenHeader = useLongForm
    ? new Uint8Array([0x81, seq.length])
    : new Uint8Array([seq.length]);
  return concat(new Uint8Array([0x30]), lenHeader, seq);
}

async function sha256(data: string | Uint8Array): Promise<Uint8Array> {
  const bytes = typeof data === "string" ? textEncoder.encode(data) : data;
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return new Uint8Array(await crypto.subtle.digest("SHA-256", copy.buffer));
}

function buildAuthData(input: {
  rpIdHash: Uint8Array;
  flags: number;
  counter: number;
  credentialId?: Uint8Array;
  cosePublicKey?: Map<number, unknown>;
}): Uint8Array {
  const header = new Uint8Array(37);
  header.set(input.rpIdHash, 0);
  header[32] = input.flags;
  header[33] = (input.counter >>> 24) & 0xff;
  header[34] = (input.counter >>> 16) & 0xff;
  header[35] = (input.counter >>> 8) & 0xff;
  header[36] = input.counter & 0xff;

  if (!input.credentialId || !input.cosePublicKey) {
    return header;
  }

  const aaguid = new Uint8Array(16);
  const credLen = new Uint8Array([
    (input.credentialId.length >> 8) & 0xff,
    input.credentialId.length & 0xff,
  ]);
  return concat(
    header,
    aaguid,
    credLen,
    input.credentialId,
    cborEncode(input.cosePublicKey),
  );
}

function encodeClientData(input: {
  type: "webauthn.create" | "webauthn.get";
  challenge: string;
  origin: string;
}): string {
  return base64UrlEncode(textEncoder.encode(JSON.stringify(input)));
}

describe("WebAuthn passkey crypto & helpers", () => {
  it("encodes/decodes base64url, resolves RP context, and manages HMAC challenge tokens", async () => {
    const sample = new Uint8Array([0, 1, 250, 251, 255]);
    const encoded = base64UrlEncode(sample);
    expect(encoded).not.toMatch(/[+/=]/);
    expect(Array.from(base64UrlDecode(encoded))).toEqual(Array.from(sample));

    const rp = resolveRpContext(
      new Request("https://analytics.example.test:8443/login"),
    );
    expect(rp).toEqual({
      rpId: "analytics.example.test",
      origin: "https://analytics.example.test:8443",
    });

    const { env } = createTestEnv();
    const { challenge, challengeToken } = await createPasskeyChallengeToken(
      env,
      { kind: "register", userId: "user-1" },
    );
    const verified = await verifyPasskeyChallengeToken(
      env,
      challengeToken,
      "register",
    );
    expect(verified).toMatchObject({ challenge, userId: "user-1" });

    // Rejects wrong kind, malformed token, bad signature, or expired token
    expect(
      await verifyPasskeyChallengeToken(env, challengeToken, "authenticate"),
    ).toBeNull();
    expect(
      await verifyPasskeyChallengeToken(env, "invalid", "register"),
    ).toBeNull();
    expect(
      await verifyPasskeyChallengeToken(env, ".sig", "register"),
    ).toBeNull();
    expect(
      await verifyPasskeyChallengeToken(env, "payload.***", "register"),
    ).toBeNull();
    const [payloadPart, sigPart] = challengeToken.split(".");
    expect(
      await verifyPasskeyChallengeToken(
        env,
        `${payloadPart}.AAAA${sigPart.slice(4)}`,
        "register",
      ),
    ).toBeNull();

    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 400_000);
    expect(
      await verifyPasskeyChallengeToken(env, challengeToken, "register"),
    ).toBeNull();

    const emptySecretEnv = { DB: env.DB } as unknown as Env;
    await expect(
      createPasskeyChallengeToken(emptySecretEnv, { kind: "authenticate" }),
    ).rejects.toThrow("MAIN_SECRET or DAILY_SALT_SECRET is required");
  });

  it("verifies ES256 (-7) registration and authentication including counter replay checks", async () => {
    const keyPair = (await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const jwk = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
    const x = base64UrlDecode(jwk.x!);
    const y = base64UrlDecode(jwk.y!);

    const rpId = "app.example.test";
    const origin = "https://app.example.test";
    const rpIdHash = await sha256(rpId);
    const credentialId = crypto.getRandomValues(new Uint8Array(16));
    const coseMap = new Map<number, unknown>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, x],
      [-3, y],
    ]);

    const regChallenge = "reg-challenge-1";
    const regAuthData = buildAuthData({
      rpIdHash,
      flags: 0x41,
      counter: 1,
      credentialId,
      cosePublicKey: coseMap,
    });
    const attestationObject = base64UrlEncode(
      cborEncode(
        new Map<string, unknown>([
          ["fmt", "none"],
          ["attStmt", new Map()],
          ["authData", regAuthData],
        ]),
      ),
    );
    const regClientDataJSON = encodeClientData({
      type: "webauthn.create",
      challenge: regChallenge,
      origin,
    });

    const verifiedReg = await verifyPasskeyRegistration({
      credential: {
        id: base64UrlEncode(credentialId),
        response: {
          clientDataJSON: regClientDataJSON,
          attestationObject,
          transports: ["internal", "hybrid"],
        },
      },
      expectedChallenge: regChallenge,
      expectedOrigin: origin,
      rpId,
    });
    expect(verifiedReg.algorithm).toBe(-7);
    expect(verifiedReg.counter).toBe(1);
    expect(verifiedReg.transports).toEqual(["internal", "hybrid"]);

    // Sign assertion with ES256 and convert WebCrypto raw sig to DER
    const authChallenge = "auth-challenge-1";
    const authClientDataJSON = encodeClientData({
      type: "webauthn.get",
      challenge: authChallenge,
      origin,
    });
    const authData = buildAuthData({
      rpIdHash,
      flags: 0x05,
      counter: 2,
    });
    const clientHash = await sha256(base64UrlDecode(authClientDataJSON));
    const signedData = concat(authData, clientHash);
    const rawSig = new Uint8Array(
      await crypto.subtle.sign(
        { name: "ECDSA", hash: "SHA-256" },
        keyPair.privateKey,
        concat(signedData).buffer as ArrayBuffer,
      ),
    );
    const derSig = rawEcdsaToDer(rawSig, true);

    const verifiedAuth = await verifyPasskeyAuthentication({
      credential: {
        id: verifiedReg.credentialId,
        response: {
          clientDataJSON: authClientDataJSON,
          authenticatorData: base64UrlEncode(authData),
          signature: base64UrlEncode(derSig),
        },
      },
      expectedChallenge: authChallenge,
      expectedOrigin: origin,
      rpId,
      publicKeySpki: verifiedReg.publicKeySpki,
      algorithm: -7,
      previousCounter: 1,
    });
    expect(verifiedAuth.newCounter).toBe(2);

    // Rejects counter replay
    await expect(
      verifyPasskeyAuthentication({
        credential: {
          id: verifiedReg.credentialId,
          response: {
            clientDataJSON: authClientDataJSON,
            authenticatorData: base64UrlEncode(authData),
            signature: base64UrlEncode(derSig),
          },
        },
        expectedChallenge: authChallenge,
        expectedOrigin: origin,
        rpId,
        publicKeySpki: verifiedReg.publicKeySpki,
        algorithm: -7,
        previousCounter: 2,
      }),
    ).rejects.toThrow("webauthn_counter_replay");

    // Rejects malformed DER / invalid signature
    await expect(
      verifyPasskeyAuthentication({
        credential: {
          id: verifiedReg.credentialId,
          response: {
            clientDataJSON: authClientDataJSON,
            authenticatorData: base64UrlEncode(authData),
            signature: base64UrlEncode(new Uint8Array([0x31, 0x00])),
          },
        },
        expectedChallenge: authChallenge,
        expectedOrigin: origin,
        rpId,
        publicKeySpki: verifiedReg.publicKeySpki,
        algorithm: -7,
        previousCounter: 1,
      }),
    ).rejects.toThrow("ecdsa_invalid_der");
  });

  it("verifies RS256 (-257) and Ed25519 (-8) registration and authentication", async () => {
    const rpId = "rsa.example.test";
    const origin = "https://rsa.example.test";
    const rpIdHash = await sha256(rpId);

    // RS256 (-257)
    const rsaKeyPair = (await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const rsaJwk = await crypto.subtle.exportKey("jwk", rsaKeyPair.publicKey);
    const rsaCredId = crypto.getRandomValues(new Uint8Array(16));
    const rsaAtt = cborEncode(
      new Map<string, unknown>([
        ["fmt", "none"],
        [
          "authData",
          buildAuthData({
            rpIdHash,
            flags: 0x41,
            counter: 0,
            credentialId: rsaCredId,
            cosePublicKey: new Map<number, unknown>([
              [1, 3],
              [3, -257],
              [-1, base64UrlDecode(rsaJwk.n!)],
              [-2, base64UrlDecode(rsaJwk.e!)],
            ]),
          }),
        ],
      ]),
    );
    const rsaReg = await verifyPasskeyRegistration({
      credential: {
        id: base64UrlEncode(rsaCredId),
        response: {
          clientDataJSON: encodeClientData({
            type: "webauthn.create",
            challenge: "rsa-reg",
            origin,
          }),
          attestationObject: base64UrlEncode(rsaAtt),
        },
      },
      expectedChallenge: "rsa-reg",
      expectedOrigin: origin,
      rpId,
    });
    expect(rsaReg.algorithm).toBe(-257);

    const rsaClientData = encodeClientData({
      type: "webauthn.get",
      challenge: "rsa-auth",
      origin,
    });
    const rsaAuthData = buildAuthData({ rpIdHash, flags: 0x01, counter: 0 });
    const rsaSigned = concat(
      rsaAuthData,
      await sha256(base64UrlDecode(rsaClientData)),
    );
    const rsaSig = new Uint8Array(
      await crypto.subtle.sign(
        "RSASSA-PKCS1-v1_5",
        rsaKeyPair.privateKey,
        concat(rsaSigned).buffer as ArrayBuffer,
      ),
    );
    expect(
      await verifyPasskeyAuthentication({
        credential: {
          id: rsaReg.credentialId,
          response: {
            clientDataJSON: rsaClientData,
            authenticatorData: base64UrlEncode(rsaAuthData),
            signature: base64UrlEncode(rsaSig),
          },
        },
        expectedChallenge: "rsa-auth",
        expectedOrigin: origin,
        rpId,
        publicKeySpki: rsaReg.publicKeySpki,
        algorithm: -257,
        previousCounter: 0,
      }),
    ).toEqual({ newCounter: 0 });

    // Ed25519 (-8)
    const edKeyPair = (await crypto.subtle.generateKey("Ed25519", true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const edJwk = await crypto.subtle.exportKey("jwk", edKeyPair.publicKey);
    const edCredId = crypto.getRandomValues(new Uint8Array(16));
    const edAtt = cborEncode(
      new Map<string, unknown>([
        ["fmt", "packed"],
        [
          "attStmt",
          new Map<string, unknown>([
            ["ok", true],
            ["skip", false],
            ["nil", null],
            ["arr", [1, 2]],
          ]),
        ],
        [
          "authData",
          buildAuthData({
            rpIdHash,
            flags: 0x41,
            counter: 0,
            credentialId: edCredId,
            cosePublicKey: new Map<number, unknown>([
              [1, 1],
              [3, -8],
              [-1, 6],
              [-2, base64UrlDecode(edJwk.x!)],
            ]),
          }),
        ],
      ]),
    );
    const edReg = await verifyPasskeyRegistration({
      credential: {
        id: base64UrlEncode(edCredId),
        response: {
          clientDataJSON: encodeClientData({
            type: "webauthn.create",
            challenge: "ed-reg",
            origin,
          }),
          attestationObject: base64UrlEncode(edAtt),
        },
      },
      expectedChallenge: "ed-reg",
      expectedOrigin: origin,
      rpId,
    });
    expect(edReg.algorithm).toBe(-8);

    const edClientData = encodeClientData({
      type: "webauthn.get",
      challenge: "ed-auth",
      origin,
    });
    const edAuthData = buildAuthData({ rpIdHash, flags: 0x01, counter: 1 });
    const edSigned = concat(
      edAuthData,
      await sha256(base64UrlDecode(edClientData)),
    );
    const edSig = new Uint8Array(
      await crypto.subtle.sign(
        "Ed25519",
        edKeyPair.privateKey,
        concat(edSigned).buffer as ArrayBuffer,
      ),
    );
    expect(
      await verifyPasskeyAuthentication({
        credential: {
          id: edReg.credentialId,
          response: {
            clientDataJSON: edClientData,
            authenticatorData: base64UrlEncode(edAuthData),
            signature: base64UrlEncode(edSig),
          },
        },
        expectedChallenge: "ed-auth",
        expectedOrigin: origin,
        rpId,
        publicKeySpki: edReg.publicKeySpki,
        algorithm: -8,
        previousCounter: 0,
      }),
    ).toEqual({ newCounter: 1 });

    // Rejects invalid clientData fields and unsupported algorithm
    await expect(
      verifyPasskeyAuthentication({
        credential: {
          id: edReg.credentialId,
          response: {
            clientDataJSON: encodeClientData({
              type: "webauthn.create",
              challenge: "ed-auth",
              origin,
            }),
            authenticatorData: base64UrlEncode(edAuthData),
            signature: base64UrlEncode(edSig),
          },
        },
        expectedChallenge: "ed-auth",
        expectedOrigin: origin,
        rpId,
        publicKeySpki: edReg.publicKeySpki,
        algorithm: -8,
        previousCounter: 0,
      }),
    ).rejects.toThrow("webauthn_invalid_type");

    await expect(
      verifyPasskeyAuthentication({
        credential: {
          id: edReg.credentialId,
          response: {
            clientDataJSON: encodeClientData({
              type: "webauthn.get",
              challenge: "wrong",
              origin,
            }),
            authenticatorData: base64UrlEncode(edAuthData),
            signature: base64UrlEncode(edSig),
          },
        },
        expectedChallenge: "ed-auth",
        expectedOrigin: origin,
        rpId,
        publicKeySpki: edReg.publicKeySpki,
        algorithm: -8,
        previousCounter: 0,
      }),
    ).rejects.toThrow("webauthn_challenge_mismatch");

    await expect(
      verifyPasskeyAuthentication({
        credential: {
          id: edReg.credentialId,
          response: {
            clientDataJSON: encodeClientData({
              type: "webauthn.get",
              challenge: "ed-auth",
              origin: "https://other.test",
            }),
            authenticatorData: base64UrlEncode(edAuthData),
            signature: base64UrlEncode(edSig),
          },
        },
        expectedChallenge: "ed-auth",
        expectedOrigin: origin,
        rpId,
        publicKeySpki: edReg.publicKeySpki,
        algorithm: -8,
        previousCounter: 0,
      }),
    ).rejects.toThrow("webauthn_origin_mismatch");

    await expect(
      verifyPasskeyAuthentication({
        credential: {
          id: edReg.credentialId,
          response: {
            clientDataJSON: edClientData,
            authenticatorData: base64UrlEncode(edAuthData),
            signature: base64UrlEncode(new Uint8Array(64)),
          },
        },
        expectedChallenge: "ed-auth",
        expectedOrigin: origin,
        rpId,
        publicKeySpki: edReg.publicKeySpki,
        algorithm: -8,
        previousCounter: 0,
      }),
    ).rejects.toThrow("webauthn_signature_invalid");

    await expect(
      verifyPasskeyAuthentication({
        credential: {
          id: edReg.credentialId,
          response: {
            clientDataJSON: edClientData,
            authenticatorData: base64UrlEncode(edAuthData),
            signature: base64UrlEncode(edSig),
          },
        },
        expectedChallenge: "ed-auth",
        expectedOrigin: origin,
        rpId,
        publicKeySpki: edReg.publicKeySpki,
        algorithm: -999,
        previousCounter: 0,
      }),
    ).rejects.toThrow("webauthn_unsupported_alg_-999");
  });
});

describe("passkey-store & Hono passkey routes", () => {
  it("runs complete store lifecycle and Hono private/public passkey flows against SQLite D1", async () => {
    const { env } = createTestEnv();
    await ensurePasskeysTable(env);

    // Direct store operations
    expect(await findUserPasskeysByIdentifier(env, "   ")).toEqual([]);
    expect(await findPasskeyWithUserByCredentialId(env, "missing")).toBeNull();
    expect(
      await consumePasskeyChallenge(
        env,
        "ch-1",
        Math.floor(Date.now() / 1000) + 60,
      ),
    ).toBe(true);
    expect(
      await consumePasskeyChallenge(
        env,
        "ch-1",
        Math.floor(Date.now() / 1000) + 60,
      ),
    ).toBe(false);

    await insertUserPasskey(env, {
      id: "pk-direct",
      userId: "user-1",
      credentialId: "cred-direct",
      publicKeySpki: "spki",
      algorithm: -8,
      counter: 0,
      transports: ["internal"],
      label: "Laptop Key",
    });
    expect(await listUserPasskeys(env, "user-1")).toHaveLength(1);
    expect(await findUserPasskeysByIdentifier(env, "ALICE")).toHaveLength(1);
    await updatePasskeyUsage(env, "pk-direct", 3);
    const found = await findPasskeyWithUserByCredentialId(env, "cred-direct");
    expect(found?.passkey.counter).toBe(3);
    expect(found?.user.username).toBe("alice");
    expect(await deleteUserPasskey(env, "user-1", "pk-direct")).toBe(true);
    expect(await deleteUserPasskey(env, "user-1", "pk-direct")).toBe(false);

    // Hono app mounting both public and private passkey routes
    const app = new Hono<AppEnv>();
    let activeSession: EdgeSessionClaims | undefined = {
      userId: "user-1",
      username: "alice",
      displayName: "Alice",
      systemRole: "admin",
      exp: Math.floor(Date.now() / 1000) + 3600,
    };
    app.use("/api/private/passkey/*", async (c, next) => {
      if (activeSession) c.set("session", activeSession);
      await next();
    });
    app.route("/api/private/passkey", privatePasskeyRoutes);
    app.route("/api/public/passkey", publicPasskeyRoutes);

    const origin = "https://app.example.test";
    const rpId = "app.example.test";
    const rpIdHash = await sha256(rpId);

    // Registration options + verify with real Ed25519 key
    const regOptRes = await app.fetch(
      new Request(`${origin}/api/private/passkey/register/options`, {
        method: "POST",
      }),
      env,
    );
    expect(regOptRes.status).toBe(200);
    const regOptJson = (await regOptRes.json()) as {
      ok: boolean;
      data: { challenge: string; challengeToken: string };
    };

    const edKeyPair = (await crypto.subtle.generateKey("Ed25519", true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const edJwk = await crypto.subtle.exportKey("jwk", edKeyPair.publicKey);
    const credId = crypto.getRandomValues(new Uint8Array(16));
    const credIdB64 = base64UrlEncode(credId);
    const attObj = base64UrlEncode(
      cborEncode(
        new Map<string, unknown>([
          ["fmt", "none"],
          [
            "authData",
            buildAuthData({
              rpIdHash,
              flags: 0x41,
              counter: 0,
              credentialId: credId,
              cosePublicKey: new Map<number, unknown>([
                [1, 1],
                [3, -8],
                [-1, 6],
                [-2, base64UrlDecode(edJwk.x!)],
              ]),
            }),
          ],
        ]),
      ),
    );
    const regVerifyRes = await app.fetch(
      new Request(`${origin}/api/private/passkey/register/verify`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          challengeToken: regOptJson.data.challengeToken,
          label: "Mac Touch ID",
          credential: {
            id: credIdB64,
            response: {
              clientDataJSON: encodeClientData({
                type: "webauthn.create",
                challenge: regOptJson.data.challenge,
                origin,
              }),
              attestationObject: attObj,
              transports: ["internal"],
            },
          },
        }),
      }),
      env,
    );
    expect(regVerifyRes.status).toBe(200);
    const regVerifyJson = (await regVerifyRes.json()) as {
      ok: boolean;
      data: { id: string; label: string };
    };
    expect(regVerifyJson.data.label).toBe("Mac Touch ID");

    // Replaying same registration challenge fails with 401
    const replayReg = await app.fetch(
      new Request(`${origin}/api/private/passkey/register/verify`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          challengeToken: regOptJson.data.challengeToken,
          credential: {
            id: credIdB64,
            response: {
              clientDataJSON: "a",
              attestationObject: "b",
            },
          },
        }),
      }),
      env,
    );
    expect(replayReg.status).toBe(401);

    // List passkeys
    const listRes = await app.fetch(
      new Request(`${origin}/api/private/passkey`),
      env,
    );
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      data: { passkeys: Array<{ id: string; label: string }> };
    };
    expect(listJson.data.passkeys).toHaveLength(1);

    // Public authentication options + verify
    const authOptRes = await app.fetch(
      new Request(`${origin}/api/public/passkey/options`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "alice" }),
      }),
      env,
    );
    expect(authOptRes.status).toBe(200);
    const authOptJson = (await authOptRes.json()) as {
      data: {
        challenge: string;
        challengeToken: string;
        allowCredentials: Array<{ id: string; transports: string[] }>;
      };
    };
    expect(authOptJson.data.allowCredentials).toEqual([
      { type: "public-key", id: credIdB64, transports: ["internal"] },
    ]);

    const clientDataJSON = encodeClientData({
      type: "webauthn.get",
      challenge: authOptJson.data.challenge,
      origin,
    });
    const authData = buildAuthData({ rpIdHash, flags: 0x05, counter: 1 });
    const sig = new Uint8Array(
      await crypto.subtle.sign(
        "Ed25519",
        edKeyPair.privateKey,
        concat(authData, await sha256(base64UrlDecode(clientDataJSON)))
          .buffer as ArrayBuffer,
      ),
    );
    const authVerifyRes = await app.fetch(
      new Request(`${origin}/api/public/passkey/verify`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          challengeToken: authOptJson.data.challengeToken,
          next: "/zh-TW/app",
          credential: {
            id: credIdB64,
            response: {
              clientDataJSON,
              authenticatorData: base64UrlEncode(authData),
              signature: base64UrlEncode(sig),
            },
          },
        }),
      }),
      env,
    );
    expect(authVerifyRes.status).toBe(200);
    expect(authVerifyRes.headers.get("set-cookie")).toContain("if_session=");

    // Public options without body & error paths
    const emptyOpt = await app.fetch(
      new Request(`${origin}/api/public/passkey/options`, { method: "POST" }),
      env,
    );
    expect(emptyOpt.status).toBe(200);
    const badVerify = await app.fetch(
      new Request(`${origin}/api/public/passkey/verify`, {
        method: "POST",
        body: "{bad",
      }),
      env,
    );
    expect(badVerify.status).toBe(400);

    // Delete & 404
    const delRes = await app.fetch(
      new Request(`${origin}/api/private/passkey/${regVerifyJson.data.id}`, {
        method: "DELETE",
      }),
      env,
    );
    expect(delRes.status).toBe(200);
    const delMissing = await app.fetch(
      new Request(`${origin}/api/private/passkey/non-existent`, {
        method: "DELETE",
      }),
      env,
    );
    expect(delMissing.status).toBe(404);

    // Unauthenticated guard & fallbacks
    activeSession = undefined;
    expect(
      (await app.fetch(new Request(`${origin}/api/private/passkey`), env))
        .status,
    ).toBe(401);
    expect(
      (
        await app.fetch(
          new Request(`${origin}/api/private/passkey/register/options`, {
            method: "POST",
          }),
          env,
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await app.fetch(
          new Request(`${origin}/api/private/passkey/register/verify`, {
            method: "POST",
          }),
          env,
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await app.fetch(
          new Request(`${origin}/api/private/passkey/some-id`, {
            method: "DELETE",
          }),
          env,
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await app.fetch(
          new Request(`${origin}/api/public/passkey/unknown`, {
            method: "GET",
          }),
          env,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await app.fetch(
          new Request(`${origin}/api/private/passkey/nested/unknown`, {
            method: "GET",
          }),
          env,
        )
      ).status,
    ).toBe(404);
  });

  it("handles Hono route error paths and low-level CBOR/COSE/authData validation errors", async () => {
    const { env, db } = createTestEnv();
    const app = new Hono<AppEnv>();
    const session: EdgeSessionClaims = {
      userId: "user-1",
      username: "alice",
      displayName: "Alice",
      systemRole: "admin",
      exp: Math.floor(Date.now() / 1000) + 3600,
    };
    app.use("/api/private/passkey/*", async (c, next) => {
      c.set("session", session);
      await next();
    });
    app.route("/api/private/passkey", privatePasskeyRoutes);
    app.route("/api/public/passkey", publicPasskeyRoutes);
    const origin = "https://app.example.test";

    // private/register/verify error branches: bad json, missing payload, bad challenge, invalid attestation
    expect(
      (
        await app.fetch(
          new Request(`${origin}/api/private/passkey/register/verify`, {
            method: "POST",
            body: "{not-json",
          }),
          env,
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await app.fetch(
          new Request(`${origin}/api/private/passkey/register/verify`, {
            method: "POST",
            body: JSON.stringify({ challengeToken: "x" }),
          }),
          env,
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await app.fetch(
          new Request(`${origin}/api/private/passkey/register/verify`, {
            method: "POST",
            body: JSON.stringify({
              challengeToken: "bad.token",
              credential: {
                id: "c1",
                response: { clientDataJSON: "YQ", attestationObject: "Yg" },
              },
            }),
          }),
          env,
        )
      ).status,
    ).toBe(401);

    const regOptRes = await app.fetch(
      new Request(`${origin}/api/private/passkey/register/options`, {
        method: "POST",
      }),
      env,
    );
    const regOpt = (await regOptRes.json()) as {
      data: { challenge: string; challengeToken: string };
    };
    const badRegRes = await app.fetch(
      new Request(`${origin}/api/private/passkey/register/verify`, {
        method: "POST",
        body: JSON.stringify({
          challengeToken: regOpt.data.challengeToken,
          credential: {
            id: "c1",
            response: {
              clientDataJSON: encodeClientData({
                type: "webauthn.create",
                challenge: regOpt.data.challenge,
                origin: "https://wrong.example.test",
              }),
              attestationObject: "oA",
            },
          },
        }),
      }),
      env,
    );
    expect(badRegRes.status).toBe(400);

    // public/options with email + malformed transportsJson + public/verify errors
    await insertUserPasskey(env, {
      id: "pk-bad-json",
      userId: "user-1",
      credentialId: "cred-bad-json",
      publicKeySpki: "bad-spki",
      algorithm: -8,
      counter: 0,
      transports: [],
      label: "",
    });
    const emailOptRes = await app.fetch(
      new Request(`${origin}/api/public/passkey/options`, {
        method: "POST",
        body: JSON.stringify({ email: "alice@example.test" }),
      }),
      env,
    );
    expect(emailOptRes.status).toBe(200);

    // missing payload
    expect(
      (
        await app.fetch(
          new Request(`${origin}/api/public/passkey/verify`, {
            method: "POST",
            body: JSON.stringify({}),
          }),
          env,
        )
      ).status,
    ).toBe(400);
    // invalid challenge token
    expect(
      (
        await app.fetch(
          new Request(`${origin}/api/public/passkey/verify`, {
            method: "POST",
            body: JSON.stringify({
              challengeToken: "bad.sig",
              credential: {
                id: "cred-bad-json",
                response: {
                  clientDataJSON: "YQ",
                  authenticatorData: "YQ",
                  signature: "YQ",
                },
              },
            }),
          }),
          env,
        )
      ).status,
    ).toBe(401);

    const authOpt = (
      (await emailOptRes.json()) as {
        data: { challenge: string; challengeToken: string };
      }
    ).data;
    // unknown credential
    const notFoundVerify = await app.fetch(
      new Request(`${origin}/api/public/passkey/verify`, {
        method: "POST",
        body: JSON.stringify({
          challengeToken: authOpt.challengeToken,
          credential: {
            id: "unknown-cred",
            response: {
              clientDataJSON: "YQ",
              authenticatorData: "YQ",
              signature: "YQ",
            },
          },
        }),
      }),
      env,
    );
    expect(notFoundVerify.status).toBe(401);

    // replay of same authOpt challenge
    const replayAuth = await app.fetch(
      new Request(`${origin}/api/public/passkey/verify`, {
        method: "POST",
        body: JSON.stringify({
          challengeToken: authOpt.challengeToken,
          credential: {
            id: "cred-bad-json",
            response: {
              clientDataJSON: "YQ",
              authenticatorData: "YQ",
              signature: "YQ",
            },
          },
        }),
      }),
      env,
    );
    expect(replayAuth.status).toBe(401);

    // valid challenge with verification failure
    const freshAuthOpt = (
      (await (
        await app.fetch(
          new Request(`${origin}/api/public/passkey/options`, {
            method: "POST",
          }),
          env,
        )
      ).json()) as { data: { challenge: string; challengeToken: string } }
    ).data;
    const failedVerify = await app.fetch(
      new Request(`${origin}/api/public/passkey/verify`, {
        method: "POST",
        body: JSON.stringify({
          challengeToken: freshAuthOpt.challengeToken,
          credential: {
            id: "cred-bad-json",
            response: {
              clientDataJSON: encodeClientData({
                type: "webauthn.get",
                challenge: freshAuthOpt.challenge,
                origin: "https://other.test",
              }),
              authenticatorData: "YQ",
              signature: "YQ",
            },
          },
        }),
      }),
      env,
    );
    expect(failedVerify.status).toBe(401);

    // Low-level passkey validation error branches
    const rpId = "edge.example.test";
    const rpHash = await sha256(rpId);
    const makeReg = (attBytes: Uint8Array, ch = "c1") =>
      verifyPasskeyRegistration({
        credential: {
          id: "id",
          response: {
            clientDataJSON: encodeClientData({
              type: "webauthn.create",
              challenge: ch,
              origin,
            }),
            attestationObject: base64UrlEncode(attBytes),
          },
        },
        expectedChallenge: ch,
        expectedOrigin: origin,
        rpId,
      });

    await expect(makeReg(new Uint8Array(0))).rejects.toThrow(
      "cbor_unexpected_eof",
    );
    await expect(makeReg(new Uint8Array([0xc0]))).rejects.toThrow(
      "cbor_unsupported_major_6",
    );
    await expect(makeReg(new Uint8Array([28]))).rejects.toThrow(
      "cbor_unsupported_length_28",
    );
    await expect(makeReg(cborEncode([]))).rejects.toThrow(
      "webauthn_invalid_attestation",
    );
    await expect(
      makeReg(cborEncode(new Map([["fmt", "none"]]))),
    ).rejects.toThrow("webauthn_missing_authdata");
    await expect(
      makeReg(
        cborEncode(
          new Map<string, unknown>([["authData", new Uint8Array(10)]]),
        ),
      ),
    ).rejects.toThrow("webauthn_authdata_too_short");
    await expect(
      makeReg(
        cborEncode(
          new Map<string, unknown>([
            [
              "authData",
              buildAuthData({
                rpIdHash: new Uint8Array(32),
                flags: 0x41,
                counter: 0,
              }),
            ],
          ]),
        ),
      ),
    ).rejects.toThrow("webauthn_rpid_mismatch");
    await expect(
      makeReg(
        cborEncode(
          new Map<string, unknown>([
            [
              "authData",
              buildAuthData({ rpIdHash: rpHash, flags: 0x40, counter: 0 }),
            ],
          ]),
        ),
      ),
    ).rejects.toThrow("webauthn_user_not_present");
    await expect(
      makeReg(
        cborEncode(
          new Map<string, unknown>([
            [
              "authData",
              buildAuthData({ rpIdHash: rpHash, flags: 0x01, counter: 0 }),
            ],
          ]),
        ),
      ),
    ).rejects.toThrow("webauthn_missing_attested_credential_data");

    // COSE error branches (with attested data flag set)
    const withCose = (coseBytes: Uint8Array) =>
      makeReg(
        cborEncode(
          new Map<string, unknown>([
            [
              "authData",
              concat(
                buildAuthData({ rpIdHash: rpHash, flags: 0x41, counter: 0 }),
                new Uint8Array(16),
                new Uint8Array([0, 4]),
                new Uint8Array([1, 2, 3, 4]),
                coseBytes,
              ),
            ],
          ]),
        ),
      );
    await expect(withCose(cborEncode([]))).rejects.toThrow(
      "webauthn_invalid_cose_key",
    );
    await expect(withCose(cborEncode(new Map([[1, 2]])))).rejects.toThrow(
      "cose_missing_algorithm",
    );
    await expect(
      withCose(
        cborEncode(
          new Map<number, unknown>([
            [1, 2],
            [3, -7],
            [-1, 1],
          ]),
        ),
      ),
    ).rejects.toThrow("cose_invalid_ec2_coords");
    await expect(
      withCose(
        cborEncode(
          new Map<number, unknown>([
            [1, 3],
            [3, -257],
          ]),
        ),
      ),
    ).rejects.toThrow("cose_invalid_rsa_params");
    await expect(
      withCose(
        cborEncode(
          new Map<number, unknown>([
            [1, 1],
            [3, -8],
            [-1, 6],
          ]),
        ),
      ),
    ).rejects.toThrow("cose_invalid_ed25519_key");
    await expect(
      withCose(
        cborEncode(
          new Map<number, unknown>([
            [1, 9],
            [3, -7],
          ]),
        ),
      ),
    ).rejects.toThrow("cose_unsupported_key_type_9_alg_-7");

    // Large credentialId (>= 24 bytes) and RSA key hitting intermediate DER lengths (128..255) & zero-prefixed derInteger
    const longCredId = new Uint8Array(25);
    const rsaMediumModulus = new Uint8Array(140).fill(0x12);
    rsaMediumModulus[0] = 0x00;
    const medRes = await makeReg(
      cborEncode(
        new Map<string, unknown>([
          [
            "authData",
            buildAuthData({
              rpIdHash: rpHash,
              flags: 0x41,
              counter: 0,
              credentialId: longCredId,
              cosePublicKey: new Map<number, unknown>([
                [1, 3],
                [3, -257],
                [-1, rsaMediumModulus],
                [-2, new Uint8Array([1, 0, 1])],
              ]),
            }),
          ],
        ]),
      ),
    );
    expect(medRes.algorithm).toBe(-257);

    // DER ECDSA signature error branches (missing r, missing s) and corrupted transportsJson in DB
    const ecKeyPair = (await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const ecSpkiB64 = base64UrlEncode(
      new Uint8Array(
        await crypto.subtle.exportKey("spki", ecKeyPair.publicKey),
      ),
    );
    const dummyClientData = encodeClientData({
      type: "webauthn.get",
      challenge: "c-der",
      origin,
    });
    const dummyAuthData = buildAuthData({
      rpIdHash: rpHash,
      flags: 0x01,
      counter: 0,
    });
    await expect(
      verifyPasskeyAuthentication({
        credential: {
          id: "id",
          response: {
            clientDataJSON: dummyClientData,
            authenticatorData: base64UrlEncode(dummyAuthData),
            signature: base64UrlEncode(
              new Uint8Array([0x30, 0x02, 0x03, 0x00]),
            ),
          },
        },
        expectedChallenge: "c-der",
        expectedOrigin: origin,
        rpId,
        publicKeySpki: ecSpkiB64,
        algorithm: -7,
        previousCounter: 0,
      }),
    ).rejects.toThrow("ecdsa_missing_r");
    await expect(
      verifyPasskeyAuthentication({
        credential: {
          id: "id",
          response: {
            clientDataJSON: dummyClientData,
            authenticatorData: base64UrlEncode(dummyAuthData),
            signature: base64UrlEncode(
              new Uint8Array([0x30, 0x04, 0x02, 0x01, 0x01, 0x03]),
            ),
          },
        },
        expectedChallenge: "c-der",
        expectedOrigin: origin,
        rpId,
        publicKeySpki: ecSpkiB64,
        algorithm: -7,
        previousCounter: 0,
      }),
    ).rejects.toThrow("ecdsa_missing_s");

    db.prepare(
      "UPDATE user_passkeys SET transports_json = '{bad' WHERE id = 'pk-bad-json'",
    ).run();
    const badJsonOptRes = await app.fetch(
      new Request(`${origin}/api/public/passkey/options`, {
        method: "POST",
        body: JSON.stringify({ username: "alice" }),
      }),
      env,
    );
    expect(badJsonOptRes.status).toBe(200);
    const badJsonData = (await badJsonOptRes.json()) as {
      data: { allowCredentials: Array<{ transports: string[] }> };
    };
    expect(badJsonData.data.allowCredentials[0]?.transports).toEqual([]);
  });
});
