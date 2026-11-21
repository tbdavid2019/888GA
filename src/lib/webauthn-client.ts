export function isPasskeySupported(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.PublicKeyCredential !== "undefined" &&
    typeof navigator !== "undefined" &&
    typeof navigator.credentials !== "undefined"
  );
}

function bufferToBase64Url(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function base64UrlToBuffer(input: string): ArrayBuffer {
  const normalized = input.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "===".slice((normalized.length + 3) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out.buffer;
}

export interface PasskeyItem {
  id: string;
  label: string;
  createdAt: number;
  lastUsedAt: number | null;
}

interface PasskeyOptionsPayload {
  ok?: boolean;
  message?: string;
  data?: {
    challenge: string;
    challengeToken: string;
    rpId?: string;
    rp?: { id: string; name: string };
    user?: { id: string; name: string; displayName: string };
    pubKeyCredParams?: PublicKeyCredentialParameters[];
    timeout?: number;
    attestation?: AttestationConveyancePreference;
    authenticatorSelection?: AuthenticatorSelectionCriteria;
    userVerification?: UserVerificationRequirement;
    allowCredentials?: Array<{
      type: "public-key";
      id: string;
      transports?: AuthenticatorTransport[];
    }>;
    excludeCredentials?: Array<{
      type: "public-key";
      id: string;
    }>;
  };
}

export async function authenticateWithPasskey(input: {
  username?: string;
  next: string;
}): Promise<{ ok: boolean; next?: string; message?: string }> {
  const optRes = await fetch("/api/public/passkey/options", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      ...(input.username?.trim() ? { username: input.username.trim() } : {}),
    }),
  });
  const optJson = (await optRes.json()) as PasskeyOptionsPayload;
  if (!optRes.ok || !optJson.ok || !optJson.data) {
    return {
      ok: false,
      message: optJson.message || "Failed to start passkey sign-in",
    };
  }

  const opts = optJson.data;
  const credential = (await navigator.credentials.get({
    publicKey: {
      challenge: base64UrlToBuffer(opts.challenge),
      rpId: opts.rpId,
      timeout: opts.timeout ?? 60_000,
      userVerification: opts.userVerification ?? "preferred",
      allowCredentials: (opts.allowCredentials ?? []).map((item) => ({
        type: "public-key",
        id: base64UrlToBuffer(item.id),
        ...(item.transports?.length ? { transports: item.transports } : {}),
      })),
    },
  })) as PublicKeyCredential | null;

  if (!credential) {
    return { ok: false, message: "Passkey sign-in was cancelled" };
  }

  const response = credential.response as AuthenticatorAssertionResponse;
  const verifyRes = await fetch("/api/public/passkey/verify", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      challengeToken: opts.challengeToken,
      next: input.next,
      credential: {
        id: credential.id,
        rawId: bufferToBase64Url(credential.rawId),
        response: {
          clientDataJSON: bufferToBase64Url(response.clientDataJSON),
          authenticatorData: bufferToBase64Url(response.authenticatorData),
          signature: bufferToBase64Url(response.signature),
          userHandle: response.userHandle
            ? bufferToBase64Url(response.userHandle)
            : null,
        },
      },
    }),
  });
  const verifyJson = (await verifyRes.json()) as {
    ok?: boolean;
    message?: string;
    data?: { next?: string };
  };
  if (!verifyRes.ok || !verifyJson.ok) {
    return {
      ok: false,
      message: verifyJson.message || "Passkey verification failed",
    };
  }
  return { ok: true, next: verifyJson.data?.next || input.next };
}

export async function registerPasskey(label: string): Promise<{
  ok: boolean;
  passkey?: { id: string; label: string };
  message?: string;
}> {
  const optRes = await fetch("/api/private/passkey/register/options", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  const optJson = (await optRes.json()) as PasskeyOptionsPayload;
  if (!optRes.ok || !optJson.ok || !optJson.data?.rp || !optJson.data?.user) {
    return {
      ok: false,
      message: optJson.message || "Failed to start passkey registration",
    };
  }

  const opts = optJson.data;
  const credential = (await navigator.credentials.create({
    publicKey: {
      challenge: base64UrlToBuffer(opts.challenge),
      rp: opts.rp!,
      user: {
        id: base64UrlToBuffer(opts.user!.id),
        name: opts.user!.name,
        displayName: opts.user!.displayName,
      },
      pubKeyCredParams: opts.pubKeyCredParams ?? [
        { type: "public-key", alg: -7 },
        { type: "public-key", alg: -257 },
      ],
      timeout: opts.timeout ?? 60_000,
      attestation: opts.attestation ?? "none",
      authenticatorSelection: opts.authenticatorSelection ?? {
        residentKey: "preferred",
        userVerification: "preferred",
      },
      excludeCredentials: (opts.excludeCredentials ?? []).map((item) => ({
        type: "public-key",
        id: base64UrlToBuffer(item.id),
      })),
    },
  })) as PublicKeyCredential | null;

  if (!credential) {
    return { ok: false, message: "Passkey registration was cancelled" };
  }

  const response = credential.response as AuthenticatorAttestationResponse;
  const transports =
    typeof response.getTransports === "function"
      ? response.getTransports()
      : [];

  const verifyRes = await fetch("/api/private/passkey/register/verify", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      challengeToken: opts.challengeToken,
      label,
      credential: {
        id: credential.id,
        rawId: bufferToBase64Url(credential.rawId),
        response: {
          clientDataJSON: bufferToBase64Url(response.clientDataJSON),
          attestationObject: bufferToBase64Url(response.attestationObject),
          transports,
        },
      },
    }),
  });
  const verifyJson = (await verifyRes.json()) as {
    ok?: boolean;
    message?: string;
    data?: { id: string; label: string };
  };
  if (!verifyRes.ok || !verifyJson.ok || !verifyJson.data) {
    return {
      ok: false,
      message: verifyJson.message || "Passkey registration failed",
    };
  }
  return { ok: true, passkey: verifyJson.data };
}
