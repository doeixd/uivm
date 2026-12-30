import {
  Schema,
  decodeDeltaFrame,
  encodeDeltaFrame,
  parseDeltaFrame,
  stringifyDeltaFrame,
} from "@doeixd/uivm-core";
import type { ServerMessage } from "../transport.js";
import { decodeClientMessage } from "./messages.js";
import {
  ClientHelloPacketSchema,
  ServerReadyPacketSchema,
  isServerMessagePacket,
  type ClientHelloPacket,
  type ClientMessagePacket,
  type ServerMessagePacket,
  type ServerReadyPacket,
  type WirePacket,
} from "./envelope.js";

/** Wire payload representation supported by standard network packet codecs. */
export type WireData = string | Uint8Array;

/** Stateless single-packet wire codec (JSON string or binary Uint8Array). */
export interface PacketCodec<W extends WireData = WireData> {
  readonly name: string;
  encode(packet: WirePacket): W;
  decode(data: W): WirePacket;
}

/** Plain-object codec for structured-clone transports (MessagePort / SharedWorker / Worker). */
export interface StructuredPacketCodec {
  readonly name: string;
  encode(packet: WirePacket): unknown;
  decode(data: unknown): WirePacket;
}

/** Incremental streaming frame decoder for chunked byte transports (TCP / Unix / WebTransport). */
export interface PacketDecoder {
  push(chunk: Uint8Array): readonly WirePacket[];
  end(): void;
}

const decodeClientHello = Schema.decodeUnknownSync(ClientHelloPacketSchema);
const decodeServerReady = Schema.decodeUnknownSync(ServerReadyPacketSchema);

function decodeParsedWireObject(raw: unknown): WirePacket {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid wire packet: expected object");
  }
  const obj = raw as Record<string, unknown>;
  if (obj.kind === "hello") {
    return decodeClientHello(obj) as ClientHelloPacket;
  }
  if (obj.kind === "ready") {
    return decodeServerReady(obj) as ServerReadyPacket;
  }
  if (obj.kind === "message") {
    const msg = obj.message;
    if (msg === null || typeof msg !== "object" || Array.isArray(msg)) {
      throw new Error("Invalid wire message packet: missing message object");
    }
    const msgObj = msg as Record<string, unknown>;
    if (msgObj.type === "frame") {
      const seq = obj.sequence;
      if (seq !== undefined && (typeof seq !== "number" || !Number.isFinite(seq))) {
        throw new Error("Invalid server message packet: sequence must be a finite number");
      }
      const rawFrame = msgObj.frame;
      const frame =
        typeof rawFrame === "string"
          ? parseDeltaFrame(rawFrame)
          : decodeDeltaFrame(rawFrame);
      const serverMessage: ServerMessage = { type: "frame", frame };
      const packet: ServerMessagePacket =
        seq !== undefined
          ? { kind: "message", sequence: seq, message: serverMessage }
          : { kind: "message", message: serverMessage };
      return packet;
    }
    const clientMessage = decodeClientMessage(msgObj);
    const packet: ClientMessagePacket = { kind: "message", message: clientMessage };
    return packet;
  }
  throw new Error(`Invalid wire packet kind: ${String(obj.kind)}`);
}

/**
 * JSON string packet codec reusing `stringifyDeltaFrame` / `parseDeltaFrame` / `decodeDeltaFrame`
 * so BigInt watermarks/LSNs and Effect `AsyncResult` values round-trip with full fidelity.
 */
export function createJsonPacketCodec(): PacketCodec<string> {
  return {
    name: "json",
    encode(packet: WirePacket): string {
      if (isServerMessagePacket(packet)) {
        const frameJson = stringifyDeltaFrame(packet.message.frame);
        if (packet.sequence !== undefined) {
          if (!Number.isFinite(packet.sequence)) {
            throw new Error("Invalid server message packet: sequence must be a finite number");
          }
          return `{"kind":"message","sequence":${packet.sequence},"message":{"type":"frame","frame":${frameJson}}}`;
        }
        return `{"kind":"message","message":{"type":"frame","frame":${frameJson}}}`;
      }
      return JSON.stringify(packet);
    },
    decode(data: string): WirePacket {
      if (typeof data !== "string") {
        throw new Error("JSON packet codec expected a string payload");
      }
      return decodeParsedWireObject(JSON.parse(data));
    },
  };
}

export interface NdjsonPacketDecoderOptions {
  /** Maximum byte length allowed for a single NDJSON line. Defaults to `1_048_576` (1 MiB). */
  readonly maxFrameBytes?: number;
  /** Underlying JSON string packet codec (defaults to `createJsonPacketCodec()`). */
  readonly codec?: PacketCodec<string>;
}

const concatBytes = (chunks: readonly Uint8Array[], totalLength: number): Uint8Array => {
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
};

/**
 * Incremental UTF-8 newline-delimited JSON decoder for chunked byte streams (TCP/Unix/WebTransport).
 * Splits strictly on byte `0x0A` (`\n`), which never occurs inside multi-byte UTF-8 sequences.
 */
export function createNdjsonPacketDecoder(
  options: NdjsonPacketDecoderOptions = {},
): PacketDecoder {
  const maxFrameBytes = Math.max(1, options.maxFrameBytes ?? 1_048_576);
  const codec = options.codec ?? createJsonPacketCodec();
  const textDecoder = new TextDecoder("utf-8", { fatal: true });

  let pendingChunks: Uint8Array[] = [];
  let pendingBytes = 0;
  let failed = false;

  const decodeLine = (bytes: Uint8Array): WirePacket | undefined => {
    let end = bytes.byteLength;
    if (end > 0 && bytes[end - 1] === 0x0d) {
      end -= 1;
    }
    if (end === 0) return undefined;
    const line = textDecoder.decode(end === bytes.byteLength ? bytes : bytes.subarray(0, end));
    if (line.trim().length === 0) return undefined;
    return codec.decode(line);
  };

  return {
    push(chunk: Uint8Array): readonly WirePacket[] {
      if (failed) {
        throw new Error("NDJSON packet decoder is in a failed state");
      }
      const packets: WirePacket[] = [];
      let start = 0;

      for (let i = 0; i < chunk.byteLength; i++) {
        if (chunk[i] === 0x0a) {
          const segmentLen = i - start;
          const lineLen = pendingBytes + segmentLen;
          if (lineLen > maxFrameBytes) {
            failed = true;
            pendingChunks = [];
            pendingBytes = 0;
            throw new RangeError(
              `NDJSON frame exceeds maxFrameBytes (${lineLen} > ${maxFrameBytes})`,
            );
          }
          let lineBytes: Uint8Array;
          if (pendingBytes === 0) {
            lineBytes = chunk.subarray(start, i);
          } else {
            if (segmentLen > 0) pendingChunks.push(chunk.subarray(start, i));
            lineBytes = concatBytes(pendingChunks, lineLen);
            pendingChunks = [];
            pendingBytes = 0;
          }
          try {
            const packet = decodeLine(lineBytes);
            if (packet !== undefined) packets.push(packet);
          } catch (error) {
            failed = true;
            throw error;
          }
          start = i + 1;
        }
      }

      if (start < chunk.byteLength) {
        const tail = chunk.subarray(start);
        if (pendingBytes + tail.byteLength > maxFrameBytes) {
          failed = true;
          pendingChunks = [];
          pendingBytes = 0;
          throw new RangeError(
            `NDJSON frame exceeds maxFrameBytes (${pendingBytes + tail.byteLength} > ${maxFrameBytes})`,
          );
        }
        // Copy tail so caller buffer reuse cannot mutate buffered bytes
        pendingChunks.push(new Uint8Array(tail));
        pendingBytes += tail.byteLength;
      }

      return packets;
    },

    end(): void {
      if (failed) {
        throw new Error("NDJSON packet decoder is in a failed state");
      }
      if (pendingBytes === 0) return;
      const leftover = concatBytes(pendingChunks, pendingBytes);
      pendingChunks = [];
      pendingBytes = 0;
      const text = textDecoder.decode(leftover).trim();
      if (text.length > 0) {
        failed = true;
        throw new Error("Incomplete NDJSON frame at end of stream");
      }
    },
  };
}

/**
 * Plain-object wire codec for structured-clone transports (`MessagePort` / `SharedWorker`).
 * Encodes `DeltaFrame` via `encodeDeltaFrame` so live Effect `AsyncResult` / `Cause` / `Option`
 * instances are never passed directly through structured clone.
 */
export function createStructuredPacketCodec(): StructuredPacketCodec {
  return {
    name: "structured",
    encode(packet: WirePacket): unknown {
      if (isServerMessagePacket(packet)) {
        const wireFrame = encodeDeltaFrame(packet.message.frame);
        return packet.sequence !== undefined
          ? {
              kind: "message",
              sequence: packet.sequence,
              message: { type: "frame", frame: wireFrame },
            }
          : {
              kind: "message",
              message: { type: "frame", frame: wireFrame },
            };
      }
      return packet;
    },
    decode(data: unknown): WirePacket {
      return decodeParsedWireObject(data);
    },
  };
}
