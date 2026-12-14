import { describe, expect, it } from "vitest";

import {
  assertContentSize,
  bodyStr,
  parseFormBool,
  parseRequestBody,
  readTextWithinLimit,
  safeRedirectPath,
} from "@/lib/form-helpers";

describe("Form Validation and Parser Helpers", () => {
  describe("parseFormBool", () => {
    it("should return the fallback value for null or undefined", () => {
      expect(parseFormBool(null, true)).toBe(true);
      expect(parseFormBool(undefined, false)).toBe(false);
      expect(parseFormBool(undefined)).toBe(false); // Default fallback false
    });

    it("should return the boolean directly if input is already boolean", () => {
      expect(parseFormBool(true)).toBe(true);
      expect(parseFormBool(false)).toBe(false);
    });

    it("should parse truthy string values as true regardless of casing/spacing", () => {
      expect(parseFormBool("1")).toBe(true);
      expect(parseFormBool("true")).toBe(true);
      expect(parseFormBool("  TRUE  ")).toBe(true);
      expect(parseFormBool("on")).toBe(true);
      expect(parseFormBool("yes")).toBe(true);
      expect(parseFormBool("YES")).toBe(true);
    });

    it("should parse other string values as false", () => {
      expect(parseFormBool("0")).toBe(false);
      expect(parseFormBool("false")).toBe(false);
      expect(parseFormBool("off")).toBe(false);
      expect(parseFormBool("no")).toBe(false);
      expect(parseFormBool("hello")).toBe(false);
    });
  });

  describe("safeRedirectPath", () => {
    it("should allow relative paths that start with a single slash", () => {
      expect(safeRedirectPath("/app")).toBe("/app");
      expect(safeRedirectPath("/dashboard/settings?tab=profile")).toBe(
        "/dashboard/settings?tab=profile",
      );
    });

    it("should reject double-slashed paths to prevent protocol-relative open redirects", () => {
      expect(safeRedirectPath("//evil.com", "/app")).toBe("/app");
      expect(safeRedirectPath("///evil.com")).toBe("/app");
    });

    it("should reject absolute URLs to prevent external open redirects", () => {
      expect(safeRedirectPath("https://evil.com/app", "/fallback")).toBe(
        "/fallback",
      );
      expect(safeRedirectPath("http://evil.com")).toBe("/app");
      expect(safeRedirectPath("javascript:alert(1)")).toBe("/app");
    });

    it("should fall back for empty, whitespace, or invalid entries", () => {
      expect(safeRedirectPath("")).toBe("/app");
      expect(safeRedirectPath("   ")).toBe("/app");
      expect(safeRedirectPath(null as any)).toBe("/app");
      expect(safeRedirectPath(undefined as any)).toBe("/app");
    });
  });

  describe("parseRequestBody", () => {
    it("should parse JSON bodies if Content-Type matches application/json", async () => {
      const payload = { siteId: "456", enabled: true };
      const request = new Request("http://localhost/api", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      const parsed = await parseRequestBody(request);
      expect(parsed).toEqual(payload);
    });

    it("should parse FormData bodies if Content-Type is multipart/form-data or urlencoded", async () => {
      const formData = new FormData();
      formData.append("siteId", "789");
      formData.append("enabled", "true");

      const request = new Request("http://localhost/api", {
        method: "POST",
        body: formData,
      });

      const parsed = await parseRequestBody(request);
      expect(parsed).toEqual({
        siteId: "789",
        enabled: "true", // FormData parses fields as strings
      });
    });
  });

  describe("bodyStr", () => {
    it("should extract string values, coerce numbers, and trim whitespace", () => {
      const body = {
        name: "  Ravelloh  ",
        port: 3000,
        empty: null,
      };

      expect(bodyStr(body, "name")).toBe("Ravelloh");
      expect(bodyStr(body, "port")).toBe("3000");
      expect(bodyStr(body, "empty")).toBe("");
      expect(bodyStr(body, "missing")).toBe("");
    });
  });

  describe("assertContentSize", () => {
    it("rejects a request whose declared body is too large", () => {
      const response = assertContentSize(
        {
          headers: new Headers({ "content-length": "1025" }),
        } as Request,
        1024,
      );

      expect(response?.status).toBe(413);
      expect(response?.headers.get("content-type")).toBe("application/json");
    });

    it("ignores a non-numeric content length", () => {
      const response = assertContentSize(
        {
          headers: new Headers({ "content-length": "not-a-number" }),
        } as Request,
        1024,
      );

      expect(response).toBeNull();
    });
  });

  describe("readTextWithinLimit", () => {
    it("reads streamed bodies within the limit and rejects oversized streams without Content-Length", async () => {
      const encoder = new TextEncoder();
      const okStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('{"ok":'));
          controller.enqueue(encoder.encode("true}"));
          controller.close();
        },
      });
      const okRequest = new Request("https://collector.test/collect", {
        method: "POST",
        body: okStream,
        duplex: "half",
      } as RequestInit);
      const okResult = await readTextWithinLimit(okRequest, 64);
      expect(okResult).toEqual({ ok: true, text: '{"ok":true}' });

      const bigStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode("x".repeat(40)));
          controller.enqueue(encoder.encode("y".repeat(40)));
          controller.close();
        },
      });
      const bigRequest = new Request("https://collector.test/collect", {
        method: "POST",
        body: bigStream,
        duplex: "half",
      } as RequestInit);
      const bigResult = await readTextWithinLimit(bigRequest, 64);
      expect(bigResult.ok).toBe(false);
      if (!bigResult.ok) {
        expect(bigResult.response.status).toBe(413);
      }
    });

    it("enforces byte limits on fallback text() requests without a stream reader and does not block on cancel()", async () => {
      const fallbackOver = {
        headers: new Headers(),
        text: async () => "你".repeat(20),
      } as unknown as Request;
      const result = await readTextWithinLimit(fallbackOver, 32);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.response.status).toBe(413);
      }

      const encoder = new TextEncoder();
      const hangingCancelStream = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(encoder.encode("z".repeat(40)));
        },
        cancel() {
          return new Promise(() => {
            // Intentionally never settles.
          });
        },
      });
      const hangingRequest = new Request("https://collector.test/collect", {
        method: "POST",
        body: hangingCancelStream,
        duplex: "half",
      } as RequestInit);
      const streamResult = await readTextWithinLimit(hangingRequest, 32);
      expect(streamResult.ok).toBe(false);
    });
  });
});
