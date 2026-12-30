import { Schema } from "effect";
import { SchemaBinary } from "effect/encoding";
import type { PacketCodec, PacketDecoder } from "../protocol/codec.js";
import { WirePacketSchema, type WirePacket } from "../protocol/envelope.js";

export interface BinaryCodecOptions {
  /** Maximum permitted single binary frame byte length. */
  readonly maxFrameSize?: number;
}

const frameLimits = new WeakMap<PacketCodec<Uint8Array>, number | undefined>();

/** Negotiate the effective stream limit when a caller supplies a binary codec. */
export function binaryStreamLimit(codec: PacketCodec<any>, limit?: number): number | undefined {
  if (!frameLimits.has(codec)) {
    throw new TypeError("Binary stream framing requires createBinaryCodec(). Use message framing for custom codecs.");
  }
  const configured = frameLimits.get(codec);
  if (configured === undefined) return limit;
  return limit === undefined ? configured : Math.min(configured, limit);
}

const wirePacketBinarySchema = SchemaBinary.toCodec(WirePacketSchema);
const encodeWirePacketSync = Schema.encodeSync(wirePacketBinarySchema);
const decodeWirePacketSync = Schema.decodeUnknownSync(wirePacketBinarySchema);

/**
 * First-party compact binary packet codec built on Effect 4 `SchemaBinary`
 * and `WirePacketSchema`. Returns owned `Uint8Array` slices safe for queuing,
 * transfer, or concurrent sends.
 */
export function createBinaryCodec(
  options: BinaryCodecOptions = {},
): PacketCodec<Uint8Array> {
  const maxFrameSize =
    options.maxFrameSize !== undefined ? Math.max(1, options.maxFrameSize) : undefined;

  const codec: PacketCodec<Uint8Array> = {
    name: "schema-binary",
    encode(packet: WirePacket): Uint8Array {
      const encoded = encodeWirePacketSync(packet as any);
      if (maxFrameSize !== undefined && encoded.byteLength > maxFrameSize) {
        throw new RangeError(
          `Binary packet exceeds maxFrameSize (${encoded.byteLength} > ${maxFrameSize})`,
        );
      }
      // SchemaBinary encoded outputs may view a shared internal buffer; copy for independent ownership.
      return encoded.slice();
    },
    decode(data: Uint8Array): WirePacket {
      if (!(data instanceof Uint8Array)) {
        throw new Error("Binary packet codec expected a Uint8Array payload");
      }
      if (maxFrameSize !== undefined && data.byteLength > maxFrameSize) {
        throw new RangeError(
          `Binary packet exceeds maxFrameSize (${data.byteLength} > ${maxFrameSize})`,
        );
      }
      return decodeWirePacketSync(data) as WirePacket;
    },
  };
  frameLimits.set(codec, maxFrameSize);
  return codec;
}

/**
 * Stateful binary stream decoder built on `SchemaBinary.parser(WirePacketSchema, ...)`,
 * decoding arbitrarily fragmented or concatenated `createBinaryCodec()` frames.
 */
export function createBinaryStreamDecoder(
  options: BinaryCodecOptions = {},
): PacketDecoder {
  // SchemaBinary caps the body. Reserve the unsigned varint length prefix
  // so this limit matches encode/decode, including at 128-byte boundaries.
  let maxBody: number | undefined;
  if (options.maxFrameSize !== undefined) {
    const total = Math.max(1, options.maxFrameSize);
    let prefix = 1;
    while (prefix < 10 && total - prefix >= 128 ** prefix) prefix++;
    maxBody = total - prefix;
  }
  const parser = SchemaBinary.parser(
    WirePacketSchema,
    maxBody === undefined ? undefined : { maxFrameSize: maxBody },
  );

  return {
    push(chunk: Uint8Array): readonly WirePacket[] {
      return parser.feedSync(chunk) as readonly WirePacket[];
    },
    end(): void {
      parser.endSync();
    },
  };
}
