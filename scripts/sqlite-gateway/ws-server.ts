import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

const WEBSOCKET_GUID = "258EAFA5-E914-47DA-95CA-C5AB0C85B111";

type Listener = (event: unknown) => void;

function encodeFrame(opcode: number, payload: Uint8Array): Buffer {
  const length = payload.length;
  const headerLength = length < 126 ? 2 : length < 65536 ? 4 : 10;
  const frame = Buffer.allocUnsafe(headerLength + length);
  frame[0] = 0x80 | opcode;
  const view = new DataView(frame.buffer, frame.byteOffset, headerLength);
  if (length < 126) {
    frame[1] = length;
  } else if (length < 65536) {
    frame[1] = 126;
    view.setUint16(2, length, false);
  } else {
    frame[1] = 127;
    view.setBigUint64(2, BigInt(length), false);
  }
  frame.set(payload, headerLength);
  return frame;
}

/**
 * Lightweight RFC-6455 WebSocket adapter for the Node gateway so Cloudflare
 * Durable Object Hibernation WebSocket handlers run unchanged in Node 24.
 */
export class GatewayWebSocket {
  readyState = 1; // OPEN
  private attachment: unknown = null;
  private readonly listeners = new Map<string, Set<Listener>>();
  private buffer = Buffer.alloc(0);

  constructor(private readonly socket: Duplex) {
    socket.on("data", (chunk: Buffer) => this.handleData(chunk));
    socket.on("close", () => this.markClosed(1006, ""));
    socket.on("error", (error) => {
      this.emit("error", { type: "error", error });
      this.markClosed(1006, "");
    });
  }

  serializeAttachment(value: unknown): void {
    this.attachment = value;
  }

  deserializeAttachment(): unknown {
    return this.attachment;
  }

  addEventListener(type: string, listener: Listener): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: Listener): void {
    this.listeners.get(type)?.delete(listener);
  }

  send(data: string | Uint8Array | ArrayBuffer): void {
    if (this.readyState !== 1) {
      throw new Error("WebSocket is not open");
    }
    const payload =
      typeof data === "string"
        ? Buffer.from(data, "utf8")
        : data instanceof ArrayBuffer
          ? Buffer.from(data)
          : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    const opcode = typeof data === "string" ? 0x1 : 0x2;
    this.socket.write(encodeFrame(opcode, payload));
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState >= 2) return;
    this.readyState = 2;
    const reasonBuf = new TextEncoder().encode(reason.slice(0, 120));
    const payload = new Uint8Array(2 + reasonBuf.length);
    new DataView(payload.buffer).setUint16(0, code, false);
    payload.set(reasonBuf, 2);
    try {
      this.socket.write(encodeFrame(0x8, payload));
      this.socket.end();
    } catch {
      // Ignore write errors on closing sockets.
    }
    this.markClosed(code, reason);
  }

  private emit(type: string, event: unknown): void {
    const handlers = this.listeners.get(type);
    if (!handlers) return;
    for (const handler of handlers) {
      try {
        handler(event);
      } catch {
        // Isolate individual socket listener failures.
      }
    }
  }

  private markClosed(code: number, reason: string): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close", { type: "close", code, reason });
  }

  private handleData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 2) {
      const byte0 = this.buffer[0];
      const byte1 = this.buffer[1];
      const opcode = byte0 & 0x0f;
      const masked = (byte1 & 0x80) !== 0;
      let payloadLength = byte1 & 0x7f;
      let offset = 2;

      if (payloadLength === 126) {
        if (this.buffer.length < 4) return;
        payloadLength = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLength === 127) {
        if (this.buffer.length < 10) return;
        const bigLen = this.buffer.readBigUInt64BE(2);
        if (bigLen > 1024n * 1024n) {
          this.close(1009, "Frame too large");
          return;
        }
        payloadLength = Number(bigLen);
        offset = 10;
      }

      const maskLength = masked ? 4 : 0;
      if (this.buffer.length < offset + maskLength + payloadLength) return;

      const payload = Buffer.from(
        this.buffer.subarray(
          offset + maskLength,
          offset + maskLength + payloadLength,
        ),
      );
      if (masked) {
        const mask = this.buffer.subarray(offset, offset + 4);
        for (let i = 0; i < payload.length; i += 1) {
          payload[i] ^= mask[i % 4];
        }
      }
      this.buffer = this.buffer.subarray(offset + maskLength + payloadLength);

      if (opcode === 0x8) {
        const code =
          payload.length >= 2
            ? new DataView(payload.buffer, payload.byteOffset, 2).getUint16(
                0,
                false,
              )
            : 1000;
        const reason =
          payload.length > 2
            ? new TextDecoder().decode(payload.subarray(2))
            : "";
        this.close(code, reason);
        return;
      }
      if (opcode === 0x9) {
        this.socket.write(encodeFrame(0xa, payload));
        continue;
      }
      if (opcode === 0x1) {
        const text = new TextDecoder().decode(payload);
        if (text === "ping") {
          this.send("pong");
          continue;
        }
        this.emit("message", { type: "message", data: text });
      }
    }
  }
}

/** Completes an HTTP->WebSocket upgrade handshake on a raw Node TCP socket. */
export function upgradeGatewayWebSocket(
  request: IncomingMessage,
  socket: Duplex,
): GatewayWebSocket | null {
  const key = request.headers["sec-websocket-key"];
  if (!key || typeof key !== "string") {
    socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
    socket.destroy();
    return null;
  }

  const accept = createHash("sha1")
    .update(key + WEBSOCKET_GUID)
    .digest("base64");
  socket.write(
    [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${accept}`,
      "",
      "",
    ].join("\r\n"),
  );
  return new GatewayWebSocket(socket);
}
