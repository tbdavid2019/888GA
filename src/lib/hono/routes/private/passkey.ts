import { Hono } from "hono";

import {
  base64UrlEncode,
  createPasskeyChallengeToken,
  type RegistrationCredentialInput,
  resolveRpContext,
  verifyPasskeyChallengeToken,
  verifyPasskeyRegistration,
} from "@/lib/edge/auth/passkey";
import {
  consumePasskeyChallenge,
  deleteUserPasskey,
  insertUserPasskey,
  listUserPasskeys,
} from "@/lib/edge/auth/passkey-store";
import type { AppEnv } from "@/lib/hono/types";
import { bad, jsonResponseFor, nf as notFound, una } from "@/lib/response";

export const privatePasskeyRoutes = new Hono<AppEnv>();

privatePasskeyRoutes.get("/", async (c) => {
  const session = c.get("session");
  if (!session) return una("Unauthorized", undefined, c.req.raw);
  const passkeys = await listUserPasskeys(c.env, session.userId);
  return jsonResponseFor(
    c.req.raw,
    {
      ok: true,
      data: {
        passkeys: passkeys.map((item) => ({
          id: item.id,
          label: item.label,
          createdAt: item.createdAt,
          lastUsedAt: item.lastUsedAt,
        })),
      },
    },
    200,
    { "cache-control": "no-store" },
  );
});

privatePasskeyRoutes.post("/register/options", async (c) => {
  const session = c.get("session");
  if (!session) return una("Unauthorized", undefined, c.req.raw);

  const { rpId } = resolveRpContext(c.req.raw);
  const { challenge, challengeToken } = await createPasskeyChallengeToken(
    c.env,
    { kind: "register", userId: session.userId },
  );
  const existing = await listUserPasskeys(c.env, session.userId);
  const userIdEncoded = base64UrlEncode(
    new TextEncoder().encode(session.userId),
  );

  return jsonResponseFor(
    c.req.raw,
    {
      ok: true,
      data: {
        challenge,
        challengeToken,
        rp: {
          id: rpId,
          name: "888GA",
        },
        user: {
          id: userIdEncoded,
          name: session.username,
          displayName: session.displayName || session.username,
        },
        pubKeyCredParams: [
          { type: "public-key", alg: -7 },
          { type: "public-key", alg: -257 },
          { type: "public-key", alg: -8 },
        ],
        timeout: 60_000,
        attestation: "none",
        authenticatorSelection: {
          residentKey: "preferred",
          userVerification: "preferred",
        },
        excludeCredentials: existing.map((item) => ({
          type: "public-key",
          id: item.credentialId,
        })),
      },
    },
    200,
    { "cache-control": "no-store" },
  );
});

privatePasskeyRoutes.post("/register/verify", async (c) => {
  const session = c.get("session");
  if (!session) return una("Unauthorized", undefined, c.req.raw);

  let body: Record<string, unknown>;
  try {
    body = (await c.req.raw.json()) as Record<string, unknown>;
  } catch {
    return bad("Invalid request body", "invalid_request", c.req.raw);
  }

  const challengeToken =
    typeof body.challengeToken === "string" ? body.challengeToken : "";
  const label = typeof body.label === "string" ? body.label : "Passkey";
  const credential = body.credential as RegistrationCredentialInput | undefined;

  if (
    !challengeToken ||
    !credential?.id ||
    !credential?.response?.clientDataJSON ||
    !credential?.response?.attestationObject
  ) {
    return bad(
      "Missing passkey registration payload",
      "invalid_passkey_payload",
      c.req.raw,
    );
  }

  const verifiedChallenge = await verifyPasskeyChallengeToken(
    c.env,
    challengeToken,
    "register",
  );
  if (!verifiedChallenge || verifiedChallenge.userId !== session.userId) {
    return una(
      "Passkey registration challenge expired or invalid",
      "passkey_challenge_invalid",
      c.req.raw,
    );
  }

  const consumed = await consumePasskeyChallenge(
    c.env,
    verifiedChallenge.challenge,
    verifiedChallenge.exp,
  );
  if (!consumed) {
    return una(
      "Passkey registration challenge already used",
      "passkey_challenge_replayed",
      c.req.raw,
    );
  }

  const { rpId, origin } = resolveRpContext(c.req.raw);
  try {
    const verified = await verifyPasskeyRegistration({
      credential,
      expectedChallenge: verifiedChallenge.challenge,
      expectedOrigin: origin,
      rpId,
    });
    const id = crypto.randomUUID();
    await insertUserPasskey(c.env, {
      id,
      userId: session.userId,
      credentialId: verified.credentialId,
      publicKeySpki: verified.publicKeySpki,
      algorithm: verified.algorithm,
      counter: verified.counter,
      transports: verified.transports,
      label,
    });
    return jsonResponseFor(c.req.raw, {
      ok: true,
      data: { id, label: label.trim() || "Passkey" },
    });
  } catch (error) {
    return bad(
      error instanceof Error
        ? error.message
        : "Passkey registration verification failed",
      "passkey_registration_failed",
      c.req.raw,
    );
  }
});

privatePasskeyRoutes.delete("/:id", async (c) => {
  const session = c.get("session");
  if (!session) return una("Unauthorized", undefined, c.req.raw);
  const id = c.req.param("id");
  const deleted = await deleteUserPasskey(c.env, session.userId, id);
  if (!deleted) {
    return notFound("Passkey not found", "passkey_not_found", c.req.raw);
  }
  return jsonResponseFor(c.req.raw, { ok: true });
});

privatePasskeyRoutes.all("/*", () => notFound());
