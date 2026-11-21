import { appNow } from "@/lib/edge/runtime/e2e-clock";
import type { Env } from "@/lib/edge/types";
import { dashboardSessionSecret } from "@/lib/secrets";

const CHALLENGE_TTL_SECONDS = 300;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export type PasskeyChallengeKind = "register" | "authenticate";

interface ChallengePayload {
  kind: PasskeyChallengeKind;
  challenge: string;
  userId?: string;
  exp: number;
}

export interface VerifiedRegistration {
  credentialId: string;
  publicKeySpki: string;
  algorithm: number;
  counter: number;
  transports: string[];
}

export interface RegistrationCredentialInput {
  id: string;
  rawId?: string;
  response: {
    clientDataJSON: string;
    attestationObject: string;
    transports?: string[];
  };
}

export interface AuthenticationCredentialInput {
  id: string;
  rawId?: string;
  response: {
    clientDataJSON: string;
    authenticatorData: string;
    signature: string;
    userHandle?: string | null;
  };
}

export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

export function base64UrlDecode(input: string): Uint8Array {
  const normalized = input.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "===".slice((normalized.length + 3) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const out = new Uint8Array(bytes.length);
  out.set(bytes);
  return out.buffer;
}

async function importHmacKey(
  env: Env,
  usage: "sign" | "verify",
): Promise<CryptoKey> {
  const secret = await dashboardSessionSecret(env);
  if (!secret) {
    throw new Error(
      "MAIN_SECRET or DAILY_SALT_SECRET is required for passkey challenges",
    );
  }
  return crypto.subtle.importKey(
    "raw",
    toArrayBuffer(textEncoder.encode(secret)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    [usage],
  );
}

export async function createPasskeyChallengeToken(
  env: Env,
  input: { kind: PasskeyChallengeKind; userId?: string },
): Promise<{ challenge: string; challengeToken: string }> {
  const random = crypto.getRandomValues(new Uint8Array(32));
  const challenge = base64UrlEncode(random);
  const payload: ChallengePayload = {
    kind: input.kind,
    challenge,
    ...(input.userId ? { userId: input.userId } : {}),
    exp: Math.floor(appNow() / 1000) + CHALLENGE_TTL_SECONDS,
  };
  const encoded = base64UrlEncode(textEncoder.encode(JSON.stringify(payload)));
  const key = await importHmacKey(env, "sign");
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    toArrayBuffer(textEncoder.encode(encoded)),
  );
  return {
    challenge,
    challengeToken: `${encoded}.${base64UrlEncode(new Uint8Array(sig))}`,
  };
}

export async function verifyPasskeyChallengeToken(
  env: Env,
  token: string,
  expectedKind: PasskeyChallengeKind,
): Promise<{ challenge: string; userId?: string; exp: number } | null> {
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [encoded, sigB64] = parts;
  if (!encoded || !sigB64) return null;

  const key = await importHmacKey(env, "verify");
  let sigBytes: Uint8Array;
  try {
    sigBytes = base64UrlDecode(sigB64);
  } catch {
    return null;
  }
  const ok = await crypto.subtle.verify(
    "HMAC",
    key,
    toArrayBuffer(sigBytes),
    toArrayBuffer(textEncoder.encode(encoded)),
  );
  if (!ok) return null;

  try {
    const parsed = JSON.parse(
      textDecoder.decode(base64UrlDecode(encoded)),
    ) as ChallengePayload;
    if (
      parsed.kind !== expectedKind ||
      typeof parsed.challenge !== "string" ||
      typeof parsed.exp !== "number" ||
      parsed.exp < Math.floor(appNow() / 1000)
    ) {
      return null;
    }
    return {
      challenge: parsed.challenge,
      userId: parsed.userId,
      exp: parsed.exp,
    };
  } catch {
    return null;
  }
}

export function resolveRpContext(request: Request): {
  rpId: string;
  origin: string;
} {
  const url = new URL(request.url);
  return {
    rpId: url.hostname,
    origin: url.origin,
  };
}

function readUint16BE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] << 8) | bytes[offset + 1];
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) |
      (bytes[offset + 1] << 16) |
      (bytes[offset + 2] << 8) |
      bytes[offset + 3]) >>>
    0
  );
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) {
    diff |= left[i] ^ right[i];
  }
  return diff === 0;
}

type CborValue =
  | number
  | string
  | Uint8Array
  | boolean
  | null
  | CborValue[]
  | Map<number | string, CborValue>;

class CborReader {
  private offset = 0;
  constructor(private readonly data: Uint8Array) {}

  read(): CborValue {
    if (this.offset >= this.data.length) {
      throw new Error("cbor_unexpected_eof");
    }
    const initial = this.data[this.offset];
    this.offset += 1;
    const major = initial >> 5;
    const info = initial & 0x1f;
    const len = this.readLength(info);

    switch (major) {
      case 0:
        return len;
      case 1:
        return -1 - len;
      case 2: {
        const slice = this.data.slice(this.offset, this.offset + len);
        this.offset += len;
        return slice;
      }
      case 3: {
        const slice = this.data.slice(this.offset, this.offset + len);
        this.offset += len;
        return textDecoder.decode(slice);
      }
      case 4: {
        const arr: CborValue[] = [];
        for (let i = 0; i < len; i += 1) arr.push(this.read());
        return arr;
      }
      case 5: {
        const map = new Map<number | string, CborValue>();
        for (let i = 0; i < len; i += 1) {
          const k = this.read();
          const v = this.read();
          if (typeof k === "number" || typeof k === "string") {
            map.set(k, v);
          }
        }
        return map;
      }
      case 7:
        if (info === 20) return false;
        if (info === 21) return true;
        if (info === 22) return null;
        return null;
      default:
        throw new Error(`cbor_unsupported_major_${major}`);
    }
  }

  private readLength(info: number): number {
    if (info < 24) return info;
    if (info === 24) {
      const val = this.data[this.offset];
      this.offset += 1;
      return val;
    }
    if (info === 25) {
      const val = readUint16BE(this.data, this.offset);
      this.offset += 2;
      return val;
    }
    if (info === 26) {
      const val = readUint32BE(this.data, this.offset);
      this.offset += 4;
      return val;
    }
    throw new Error(`cbor_unsupported_length_${info}`);
  }
}

function derLength(len: number): Uint8Array {
  if (len < 128) return new Uint8Array([len]);
  if (len < 256) return new Uint8Array([0x81, len]);
  return new Uint8Array([0x82, (len >> 8) & 0xff, len & 0xff]);
}

function derWrap(tag: number, content: Uint8Array): Uint8Array {
  const lenBytes = derLength(content.length);
  const out = new Uint8Array(1 + lenBytes.length + content.length);
  out[0] = tag;
  out.set(lenBytes, 1);
  out.set(content, 1 + lenBytes.length);
  return out;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const part of parts) {
    out.set(part, pos);
    pos += part.length;
  }
  return out;
}

function derInteger(bytes: Uint8Array): Uint8Array {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0) start += 1;
  const trimmed = bytes.slice(start);
  const needsPad = (trimmed[0] & 0x80) !== 0;
  const body = needsPad ? concatBytes(new Uint8Array([0]), trimmed) : trimmed;
  return derWrap(0x02, body);
}

// ASN.1 SPKI DER headers for P-256 (ES256) and Ed25519 (EdDSA)
const P256_SPKI_PREFIX = new Uint8Array([
  0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01,
  0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00,
]);

const ED25519_SPKI_PREFIX = new Uint8Array([
  0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
]);

const RSA_OID_ALGORITHM_IDENTIFIER = new Uint8Array([
  0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01,
  0x05, 0x00,
]);

function coseKeyToSpki(coseMap: Map<number | string, CborValue>): {
  algorithm: number;
  spkiBase64: string;
} {
  const kty = coseMap.get(1);
  const alg = coseMap.get(3);
  if (typeof alg !== "number") {
    throw new Error("cose_missing_algorithm");
  }

  // EC2 P-256 (ES256 = -7)
  if (kty === 2 && alg === -7 && coseMap.get(-1) === 1) {
    const x = coseMap.get(-2);
    const y = coseMap.get(-3);
    if (
      !(x instanceof Uint8Array) ||
      !(y instanceof Uint8Array) ||
      x.length !== 32 ||
      y.length !== 32
    ) {
      throw new Error("cose_invalid_ec2_coords");
    }
    const spki = concatBytes(P256_SPKI_PREFIX, new Uint8Array([0x04]), x, y);
    return { algorithm: alg, spkiBase64: base64UrlEncode(spki) };
  }

  // RSA (RS256 = -257)
  if (kty === 3 && alg === -257) {
    const n = coseMap.get(-1);
    const e = coseMap.get(-2);
    if (!(n instanceof Uint8Array) || !(e instanceof Uint8Array)) {
      throw new Error("cose_invalid_rsa_params");
    }
    const rsaPubKey = derWrap(0x30, concatBytes(derInteger(n), derInteger(e)));
    const bitString = derWrap(
      0x03,
      concatBytes(new Uint8Array([0x00]), rsaPubKey),
    );
    const spki = derWrap(
      0x30,
      concatBytes(RSA_OID_ALGORITHM_IDENTIFIER, bitString),
    );
    return { algorithm: alg, spkiBase64: base64UrlEncode(spki) };
  }

  // OKP Ed25519 (EdDSA = -8)
  if (kty === 1 && alg === -8 && coseMap.get(-1) === 6) {
    const x = coseMap.get(-2);
    if (!(x instanceof Uint8Array) || x.length !== 32) {
      throw new Error("cose_invalid_ed25519_key");
    }
    const spki = concatBytes(ED25519_SPKI_PREFIX, x);
    return { algorithm: alg, spkiBase64: base64UrlEncode(spki) };
  }

  throw new Error(`cose_unsupported_key_type_${String(kty)}_alg_${alg}`);
}

function derEcdsaToRaw(derSig: Uint8Array): Uint8Array {
  if (derSig[0] !== 0x30) throw new Error("ecdsa_invalid_der");
  let offset = 2;
  if ((derSig[1] & 0x80) !== 0) {
    offset = 2 + (derSig[1] & 0x7f);
  }
  if (derSig[offset] !== 0x02) throw new Error("ecdsa_missing_r");
  const rLen = derSig[offset + 1];
  const rBytes = derSig.slice(offset + 2, offset + 2 + rLen);
  offset += 2 + rLen;
  if (derSig[offset] !== 0x02) throw new Error("ecdsa_missing_s");
  const sLen = derSig[offset + 1];
  const sBytes = derSig.slice(offset + 2, offset + 2 + sLen);

  const out = new Uint8Array(64);
  const rTrim = rBytes.length > 32 ? rBytes.slice(rBytes.length - 32) : rBytes;
  const sTrim = sBytes.length > 32 ? sBytes.slice(sBytes.length - 32) : sBytes;
  out.set(rTrim, 32 - rTrim.length);
  out.set(sTrim, 64 - sTrim.length);
  return out;
}

function parseClientData(
  clientDataB64: string,
  expectedType: "webauthn.create" | "webauthn.get",
  expectedChallenge: string,
  expectedOrigin: string,
): Uint8Array {
  const clientDataBytes = base64UrlDecode(clientDataB64);
  const clientData = JSON.parse(textDecoder.decode(clientDataBytes)) as {
    type?: string;
    challenge?: string;
    origin?: string;
  };
  if (clientData.type !== expectedType) {
    throw new Error("webauthn_invalid_type");
  }
  if (clientData.challenge !== expectedChallenge) {
    throw new Error("webauthn_challenge_mismatch");
  }
  if (clientData.origin !== expectedOrigin) {
    throw new Error("webauthn_origin_mismatch");
  }
  return clientDataBytes;
}

async function verifyRpIdHash(
  authData: Uint8Array,
  rpId: string,
): Promise<void> {
  if (authData.length < 37) {
    throw new Error("webauthn_authdata_too_short");
  }
  const expected = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      toArrayBuffer(textEncoder.encode(rpId)),
    ),
  );
  if (!equalBytes(authData.slice(0, 32), expected)) {
    throw new Error("webauthn_rpid_mismatch");
  }
  const flags = authData[32];
  if ((flags & 0x01) === 0) {
    throw new Error("webauthn_user_not_present");
  }
}

export async function verifyPasskeyRegistration(input: {
  credential: RegistrationCredentialInput;
  expectedChallenge: string;
  expectedOrigin: string;
  rpId: string;
}): Promise<VerifiedRegistration> {
  parseClientData(
    input.credential.response.clientDataJSON,
    "webauthn.create",
    input.expectedChallenge,
    input.expectedOrigin,
  );

  const attestationBytes = base64UrlDecode(
    input.credential.response.attestationObject,
  );
  const attestation = new CborReader(attestationBytes).read();
  if (!(attestation instanceof Map)) {
    throw new Error("webauthn_invalid_attestation");
  }
  const authData = attestation.get("authData");
  if (!(authData instanceof Uint8Array)) {
    throw new Error("webauthn_missing_authdata");
  }
  await verifyRpIdHash(authData, input.rpId);

  const flags = authData[32];
  if ((flags & 0x40) === 0) {
    throw new Error("webauthn_missing_attested_credential_data");
  }
  const counter = readUint32BE(authData, 33);
  // Skip 16-byte AAGUID at offset 37
  const credIdLen = readUint16BE(authData, 53);
  const credIdBytes = authData.slice(55, 55 + credIdLen);
  const credentialId = base64UrlEncode(credIdBytes);
  const coseKeyBytes = authData.slice(55 + credIdLen);
  const coseMap = new CborReader(coseKeyBytes).read();
  if (!(coseMap instanceof Map)) {
    throw new Error("webauthn_invalid_cose_key");
  }
  const { algorithm, spkiBase64 } = coseKeyToSpki(coseMap);
  const transports = Array.isArray(input.credential.response.transports)
    ? input.credential.response.transports.filter(
        (t): t is string => typeof t === "string",
      )
    : [];

  return {
    credentialId,
    publicKeySpki: spkiBase64,
    algorithm,
    counter,
    transports,
  };
}

export async function verifyPasskeyAuthentication(input: {
  credential: AuthenticationCredentialInput;
  expectedChallenge: string;
  expectedOrigin: string;
  rpId: string;
  publicKeySpki: string;
  algorithm: number;
  previousCounter: number;
}): Promise<{ newCounter: number }> {
  const clientDataBytes = parseClientData(
    input.credential.response.clientDataJSON,
    "webauthn.get",
    input.expectedChallenge,
    input.expectedOrigin,
  );
  const authData = base64UrlDecode(input.credential.response.authenticatorData);
  await verifyRpIdHash(authData, input.rpId);

  const newCounter = readUint32BE(authData, 33);
  if (
    (newCounter > 0 || input.previousCounter > 0) &&
    newCounter <= input.previousCounter
  ) {
    throw new Error("webauthn_counter_replay");
  }

  const clientDataHash = new Uint8Array(
    await crypto.subtle.digest("SHA-256", toArrayBuffer(clientDataBytes)),
  );
  const signedData = concatBytes(authData, clientDataHash);
  const rawSig = base64UrlDecode(input.credential.response.signature);
  const spkiBytes = base64UrlDecode(input.publicKeySpki);

  let verified = false;
  if (input.algorithm === -7) {
    const key = await crypto.subtle.importKey(
      "spki",
      toArrayBuffer(spkiBytes),
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    verified = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      toArrayBuffer(derEcdsaToRaw(rawSig)),
      toArrayBuffer(signedData),
    );
  } else if (input.algorithm === -257) {
    const key = await crypto.subtle.importKey(
      "spki",
      toArrayBuffer(spkiBytes),
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    verified = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      key,
      toArrayBuffer(rawSig),
      toArrayBuffer(signedData),
    );
  } else if (input.algorithm === -8) {
    const key = await crypto.subtle.importKey(
      "spki",
      toArrayBuffer(spkiBytes),
      "Ed25519",
      false,
      ["verify"],
    );
    verified = await crypto.subtle.verify(
      "Ed25519",
      key,
      toArrayBuffer(rawSig),
      toArrayBuffer(signedData),
    );
  } else {
    throw new Error(`webauthn_unsupported_alg_${input.algorithm}`);
  }

  if (!verified) {
    throw new Error("webauthn_signature_invalid");
  }
  return { newCounter };
}
