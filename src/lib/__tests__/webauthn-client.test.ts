import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  authenticateWithPasskey,
  isPasskeySupported,
  registerPasskey,
} from "@/lib/webauthn-client";

describe("webauthn-client", () => {
  const originalFetch = globalThis.fetch;
  const originalPublicKeyCredential = window.PublicKeyCredential;
  const originalCredentials = navigator.credentials;

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    Object.defineProperty(window, "PublicKeyCredential", {
      configurable: true,
      writable: true,
      value: originalPublicKeyCredential,
    });
    Object.defineProperty(navigator, "credentials", {
      configurable: true,
      writable: true,
      value: originalCredentials,
    });
  });

  it("detects passkey browser support", () => {
    Object.defineProperty(window, "PublicKeyCredential", {
      configurable: true,
      writable: true,
      value: undefined,
    });
    expect(isPasskeySupported()).toBe(false);

    Object.defineProperty(window, "PublicKeyCredential", {
      configurable: true,
      writable: true,
      value: function MockPublicKeyCredential() {},
    });
    Object.defineProperty(navigator, "credentials", {
      configurable: true,
      writable: true,
      value: { get: vi.fn(), create: vi.fn() },
    });
    expect(isPasskeySupported()).toBe(true);
  });

  it("authenticates with passkey and handles options, cancel, and verify failures", async () => {
    const get = vi.fn();
    Object.defineProperty(navigator, "credentials", {
      configurable: true,
      writable: true,
      value: { get, create: vi.fn() },
    });

    // Options failure
    globalThis.fetch = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: false, message: "disabled" }), {
        status: 400,
      }),
    ) as unknown as typeof fetch;
    await expect(
      authenticateWithPasskey({ next: "/zh-TW/app" }),
    ).resolves.toEqual({ ok: false, message: "disabled" });

    // Cancelled by user
    globalThis.fetch = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          ok: true,
          data: {
            challenge: "AQID",
            challengeToken: "tok-1",
            rpId: "app.test",
            allowCredentials: [
              { type: "public-key", id: "AQID", transports: ["internal"] },
            ],
          },
        }),
        { status: 200 },
      ),
    ) as unknown as typeof fetch;
    get.mockResolvedValueOnce(null);
    await expect(
      authenticateWithPasskey({ username: " alice ", next: "/app" }),
    ).resolves.toEqual({
      ok: false,
      message: "Passkey sign-in was cancelled",
    });

    // Verify failure then success
    const assertionCred = {
      id: "cred-1",
      rawId: new Uint8Array([1, 2, 3]).buffer,
      response: {
        clientDataJSON: new Uint8Array([4, 5]).buffer,
        authenticatorData: new Uint8Array([6, 7]).buffer,
        signature: new Uint8Array([8, 9]).buffer,
        userHandle: new Uint8Array([10]).buffer,
      },
    };
    get.mockResolvedValue(assertionCred);

    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ok: true,
            data: { challenge: "AQID", challengeToken: "tok-2" },
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: false, message: "bad sig" }), {
          status: 401,
        }),
      ) as unknown as typeof fetch;
    await expect(authenticateWithPasskey({ next: "/app" })).resolves.toEqual({
      ok: false,
      message: "bad sig",
    });

    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ok: true,
            data: { challenge: "AQID", challengeToken: "tok-3" },
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ ok: true, data: { next: "/zh-TW/app" } }),
          { status: 200 },
        ),
      ) as unknown as typeof fetch;
    await expect(authenticateWithPasskey({ next: "/app" })).resolves.toEqual({
      ok: true,
      next: "/zh-TW/app",
    });
  });

  it("registers a passkey and handles options, cancel, and verify responses", async () => {
    const create = vi.fn();
    Object.defineProperty(navigator, "credentials", {
      configurable: true,
      writable: true,
      value: { get: vi.fn(), create },
    });

    globalThis.fetch = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: false, message: "unauthorized" }), {
        status: 401,
      }),
    ) as unknown as typeof fetch;
    await expect(registerPasskey("Work Key")).resolves.toEqual({
      ok: false,
      message: "unauthorized",
    });

    const optionsPayload = {
      ok: true,
      data: {
        challenge: "AQID",
        challengeToken: "reg-tok",
        rp: { id: "app.test", name: "888GA" },
        user: { id: "dXNlci0x", name: "alice", displayName: "Alice" },
        excludeCredentials: [{ type: "public-key", id: "AQID" }],
      },
    };
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(optionsPayload), { status: 200 }),
      ) as unknown as typeof fetch;
    create.mockResolvedValueOnce(null);
    await expect(registerPasskey("Work Key")).resolves.toEqual({
      ok: false,
      message: "Passkey registration was cancelled",
    });

    create.mockResolvedValueOnce({
      id: "cred-new",
      rawId: new Uint8Array([1, 2]).buffer,
      response: {
        clientDataJSON: new Uint8Array([3]).buffer,
        attestationObject: new Uint8Array([4]).buffer,
        getTransports: () => ["internal"],
      },
    });
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(optionsPayload), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ok: true,
            data: { id: "pk-1", label: "Work Key" },
          }),
          { status: 200 },
        ),
      ) as unknown as typeof fetch;
    await expect(registerPasskey("Work Key")).resolves.toEqual({
      ok: true,
      passkey: { id: "pk-1", label: "Work Key" },
    });

    create.mockResolvedValueOnce({
      id: "cred-fail",
      rawId: new Uint8Array([1]).buffer,
      response: {
        clientDataJSON: new Uint8Array([2]).buffer,
        attestationObject: new Uint8Array([3]).buffer,
      },
    });
    globalThis.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(optionsPayload), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: false, message: "invalid" }), {
          status: 400,
        }),
      ) as unknown as typeof fetch;
    await expect(registerPasskey("Work Key")).resolves.toEqual({
      ok: false,
      message: "invalid",
    });
  });
});
