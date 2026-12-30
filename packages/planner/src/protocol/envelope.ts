import { Schema } from "@doeixd/uivm-core";
import type {
  ClientMessage,
  ServerMessage,
  Transport,
  TransportStatus,
} from "../transport.js";
import {
  ActionMessageSchema,
  ClientMessageSchema,
  MutateBatchMessageSchema,
  MutateMessageSchema,
  PresenceMessageSchema,
  ResyncMessageSchema,
  ServerMessageSchema,
  SetLimitMessageSchema,
  SetPriorityMessageSchema,
  SubscribeMessageSchema,
  UnsubscribeMessageSchema,
  UpdateParamsMessageSchema,
} from "./messages.js";

/** Delivery cursor identifying the last applied replayable server frame in a server generation. */
export interface ResumeCursor {
  readonly generation: string;
  readonly sequence: number;
}

export const ResumeCursorSchema = Schema.Struct({
  generation: Schema.NonEmptyString,
  sequence: Schema.Finite,
});

export interface ClientHelloPacket {
  readonly kind: "hello";
  readonly version: 1;
  readonly resumeToken?: string;
  readonly cursor?: ResumeCursor;
}

export interface ClientMessagePacket {
  readonly kind: "message";
  readonly message: ClientMessage;
}

/** Client -> server wire packet envelope. */
export type ClientPacket = ClientHelloPacket | ClientMessagePacket;

export const ClientHelloPacketSchema = Schema.Struct({
  kind: Schema.Literal("hello"),
  version: Schema.Literal(1),
  resumeToken: Schema.optionalKey(Schema.NonEmptyString),
  cursor: Schema.optionalKey(ResumeCursorSchema),
});

export const ClientMessagePacketSchema = Schema.Struct({
  kind: Schema.Literal("message"),
  message: ClientMessageSchema,
});

export const ClientPacketSchema = Schema.Union([
  ClientHelloPacketSchema,
  ClientMessagePacketSchema,
]);

export interface ServerReadyPacket {
  readonly kind: "ready";
  readonly version: 1;
  readonly resumeToken: string;
  readonly resumed: boolean;
  readonly generation: string;
}

export interface ServerMessagePacket {
  readonly kind: "message";
  readonly sequence?: number;
  readonly message: ServerMessage;
}

/** Server -> client wire packet envelope. */
export type ServerPacket = ServerReadyPacket | ServerMessagePacket;

export const ServerReadyPacketSchema = Schema.Struct({
  kind: Schema.Literal("ready"),
  version: Schema.Literal(1),
  resumeToken: Schema.NonEmptyString,
  resumed: Schema.Boolean,
  generation: Schema.NonEmptyString,
});

export const ServerMessagePacketSchema = Schema.Struct({
  kind: Schema.Literal("message"),
  sequence: Schema.optionalKey(Schema.Finite),
  message: ServerMessageSchema,
});

export const ServerPacketSchema = Schema.Union([
  ServerReadyPacketSchema,
  ServerMessagePacketSchema,
]);

/** Bidirectional protocol wire packet union. */
export type WirePacket = ClientPacket | ServerPacket;

const WirePayloadMessageSchema = Schema.Union([
  SubscribeMessageSchema,
  UpdateParamsMessageSchema,
  SetLimitMessageSchema,
  SetPriorityMessageSchema,
  UnsubscribeMessageSchema,
  PresenceMessageSchema,
  ResyncMessageSchema,
  MutateMessageSchema,
  MutateBatchMessageSchema,
  ActionMessageSchema,
  ServerMessageSchema,
]);

const WireMessagePacketSchema = Schema.Struct({
  kind: Schema.Literal("message"),
  sequence: Schema.optionalKey(Schema.Finite),
  message: WirePayloadMessageSchema,
});

export const WirePacketSchema = Schema.Union([
  ClientHelloPacketSchema,
  ServerReadyPacketSchema,
  WireMessagePacketSchema,
]);

/** Lifecycle-managed client transport with status observation, explicit reconnect, and close. */
export interface ManagedTransport extends Transport {
  readonly status: TransportStatus;
  onStatusChange(listener: (status: TransportStatus) => void): () => void;
  reconnect(): void;
  close(): void;
}

/** Authenticated peer metadata passed when accepting a server connection. */
export interface AcceptedConnection<S = unknown> {
  readonly session: S;
  readonly sessionKey: string;
}

/** Shared server-side connection hub tuning and backpressure limits. */
export interface ConnectionOptions {
  /** Max replayable server frames retained per connection for gap-free resume. Defaults to `256`. */
  readonly historySize?: number;
  /** Grace window in ms to keep cuts/history warm after disconnect. Defaults to `0` (immediate disposal). */
  readonly reconnectLeaseMs?: number;
  /** Max queued outbound packets per connection before disconnecting the slow peer. Defaults to `1000`. */
  readonly maxQueueSize?: number;
  /** Max buffered outbound bytes per connection before disconnecting the slow peer. */
  readonly maxBufferedBytes?: number;
  /** Max allowed inbound frame size in bytes. Defaults to `1_048_576` (1 MiB). */
  readonly maxFrameBytes?: number;
}

export const isClientHelloPacket = (
  packet: WirePacket,
): packet is ClientHelloPacket => packet.kind === "hello";

export const isServerReadyPacket = (
  packet: WirePacket,
): packet is ServerReadyPacket => packet.kind === "ready";

export const isServerMessagePacket = (
  packet: WirePacket,
): packet is ServerMessagePacket =>
  packet.kind === "message" &&
  packet.message !== null &&
  typeof packet.message === "object" &&
  (packet.message as { type?: unknown }).type === "frame";

export const isClientMessagePacket = (
  packet: WirePacket,
): packet is ClientMessagePacket =>
  packet.kind === "message" && !isServerMessagePacket(packet);

export const isClientPacket = (packet: WirePacket): packet is ClientPacket =>
  isClientHelloPacket(packet) || isClientMessagePacket(packet);

export const isServerPacket = (packet: WirePacket): packet is ServerPacket =>
  isServerReadyPacket(packet) || isServerMessagePacket(packet);
