import { Hono } from "hono";

import { buildSessionLoginResponse } from "@/lib/edge/auth/legacy-auth";
import {
  type AuthenticationCredentialInput,
  createPasskeyChallengeToken,
  resolveRpContext,
  verifyPasskeyAuthentication,
  verifyPasskeyChallengeToken,
} from "@/lib/edge/auth/passkey";
import {
  consumePasskeyChallenge,
  findPasskeyWithUserByCredentialId,
  findUserPasskeysByIdentifier,
  updatePasskeyUsage,
} from "@/lib/edge/auth/passkey-store";
import type { AppEnv } from "@/lib/hono/types";
import { bad, jsonResponseFor, nf as notFound, una } from "@/lib/response";

const isDemoBuild = import.meta.env.VITE_DEMO_MODE === "1";

export const publicPasskeyRoutes = new Hono<AppEnv>();

function parseTransports(json: string): string[] {
  try {
    const parsed = JSON.parse(json) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((t): t is string => typeof t === "string")
      : [];
  } catch {
    return [];
  }
}

publicPasskeyRoutes.post("/options", async (c) => {
  if (isDemoBuild) {
    return bad(
      "Passkey sign-in is disabled in demo mode",
      "demo_read_only",
      c.req.raw,
    );
  }
  let body: Record<string, unknown> = {};
  try {
    body = (await c.req.raw.json()) as Record<string, unknown>;
  } catch {
    // Allow empty body for discoverable (usernameless) passkey login.
  }
  const identifier =
    typeof body.username === "string"
      ? body.username
      : typeof body.email === "string"
        ? body.email
        : "";

  const { rpId } = resolveRpContext(c.req.raw);
  const { challenge, challengeToken } = await createPasskeyChallengeToken(
    c.env,
    { kind: "authenticate" },
  );
  const credentials = identifier.trim()
    ? await findUserPasskeysByIdentifier(c.env, identifier)
    : [];

  return jsonResponseFor(
    c.req.raw,
    {
      ok: true,
      data: {
        challenge,
        challengeToken,
        rpId,
        timeout: 60_000,
        userVerification: "preferred",
        allowCredentials: credentials.map((item) => ({
          type: "public-key",
          id: item.credentialId,
          transports: parseTransports(item.transportsJson),
        })),
      },
    },
    200,
    { "cache-control": "no-store" },
  );
});

publicPasskeyRoutes.post("/verify", async (c) => {
  if (isDemoBuild) {
    return bad(
      "Passkey sign-in is disabled in demo mode",
      "demo_read_only",
      c.req.raw,
    );
  }
  let body: Record<string, unknown>;
  try {
    body = (await c.req.raw.json()) as Record<string, unknown>;
  } catch {
    return bad("Invalid request body", "invalid_request", c.req.raw);
  }

  const challengeToken =
    typeof body.challengeToken === "string" ? body.challengeToken : "";
  const credential = body.credential as
    AuthenticationCredentialInput | undefined;
  const nextPath = typeof body.next === "string" ? body.next : "/app";

  if (
    !challengeToken ||
    !credential?.id ||
    !credential?.response?.clientDataJSON ||
    !credential?.response?.authenticatorData ||
    !credential?.response?.signature
  ) {
    return bad(
      "Missing passkey assertion",
      "invalid_passkey_payload",
      c.req.raw,
    );
  }

  const verifiedChallenge = await verifyPasskeyChallengeToken(
    c.env,
    challengeToken,
    "authenticate",
  );
  if (!verifiedChallenge) {
    return una(
      "Passkey challenge expired or invalid",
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
      "Passkey challenge already used",
      "passkey_challenge_replayed",
      c.req.raw,
    );
  }

  const record = await findPasskeyWithUserByCredentialId(c.env, credential.id);
  if (!record) {
    return una("Passkey not recognized", "passkey_not_found", c.req.raw);
  }

  const { rpId, origin } = resolveRpContext(c.req.raw);
  try {
    const { newCounter } = await verifyPasskeyAuthentication({
      credential,
      expectedChallenge: verifiedChallenge.challenge,
      expectedOrigin: origin,
      rpId,
      publicKeySpki: record.passkey.publicKeySpki,
      algorithm: record.passkey.algorithm,
      previousCounter: record.passkey.counter,
    });
    await updatePasskeyUsage(c.env, record.passkey.id, newCounter);
  } catch (error) {
    return una(
      error instanceof Error ? error.message : "Passkey verification failed",
      "passkey_verification_failed",
      c.req.raw,
    );
  }

  return buildSessionLoginResponse(c.req.raw, c.env, record.user, nextPath);
});

publicPasskeyRoutes.all("/*", () => notFound());
