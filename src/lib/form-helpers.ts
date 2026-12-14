export function parseFormBool(value: unknown, fallback = false): boolean {
  if (value === null || value === undefined) return fallback;
  if (typeof value === "boolean") return value;
  const normalized = String(value).trim().toLowerCase();
  return (
    normalized === "1" ||
    normalized === "true" ||
    normalized === "on" ||
    normalized === "yes"
  );
}

export function safeRedirectPath(
  input: FormDataEntryValue | null | string | undefined,
  fallback = "/app",
): string {
  const raw = String(input || "").trim();
  if (!raw.startsWith("/") || raw.startsWith("//")) return fallback;
  return raw;
}

/**
 * Parse request body as a Record regardless of Content-Type.
 * Supports both JSON and FormData submissions.
 */
export async function parseRequestBody(
  request: Request,
): Promise<Record<string, unknown>> {
  const ct = (request.headers.get("content-type") || "").toLowerCase();
  if (ct.includes("application/json")) {
    return (await request.json()) as Record<string, unknown>;
  }
  const formData = await request.formData();
  const result: Record<string, unknown> = {};
  formData.forEach((value, key) => {
    result[key] = value;
  });
  return result;
}

/** Safely read a string field from the parsed body. */
export function bodyStr(body: Record<string, unknown>, key: string): string {
  return String(body[key] ?? "").trim();
}

// Body 大小限制常量
export const BODY_SIZE_LIMITS = {
  COLLECT: 48 * 1024, // 48KB - 采集端
  LOGIN: 4 * 1024, // 4KB - 登录接口
  ADMIN_API: 256 * 1024, // 256KB - 管理 API
} as const;

function payloadTooLargeResponse(maxSize: number): Response {
  return new Response(
    JSON.stringify({
      ok: false,
      error: "Payload Too Large",
      maxSize,
    }),
    {
      status: 413,
      headers: { "content-type": "application/json" },
    },
  );
}

/**
 * 检查请求 body 大小是否超过限制
 * @param request - 请求对象
 * @param maxSize - 最大允许的字节数
 * @returns 如果超过限制返回错误响应，否则返回 null
 */
export function assertContentSize(
  request: Request,
  maxSize: number,
): Response | null {
  const contentLength = request.headers.get("content-length");
  if (contentLength) {
    const size = Number(contentLength);
    if (Number.isFinite(size) && size > maxSize) {
      return payloadTooLargeResponse(maxSize);
    }
  }
  return null;
}

/**
 * Read a UTF-8 request body while enforcing a hard byte cap even when
 * Content-Length is omitted or inaccurate (e.g. chunked transfer encoding).
 */
export async function readTextWithinLimit(
  request: Request,
  maxSize: number,
): Promise<{ ok: true; text: string } | { ok: false; response: Response }> {
  const headerError = assertContentSize(request, maxSize);
  if (headerError) {
    return { ok: false, response: headerError };
  }

  const reader = request.body?.getReader?.();
  if (!reader) {
    const text = await request.text();
    if (new TextEncoder().encode(text).byteLength > maxSize) {
      return { ok: false, response: payloadTooLargeResponse(maxSize) };
    }
    return { ok: true, text };
  }

  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxSize) {
        void reader.cancel().catch(() => undefined);
        return { ok: false, response: payloadTooLargeResponse(maxSize) };
      }
      chunks.push(decoder.decode(value, { stream: true }));
    }
    chunks.push(decoder.decode());
    return { ok: true, text: chunks.join("") };
  } finally {
    reader.releaseLock();
  }
}
