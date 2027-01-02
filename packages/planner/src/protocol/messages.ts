import {
  DeltaFrameSchema,
  PrioritySchema,
  Schema,
} from "@doeixd/uivm-core";
import type {
  BatchMutationOp,
  ClientMessage,
  ServerMessage,
} from "../transport.js";

export type { BatchMutationOp, ClientMessage, ServerMessage };

const NonEmptyIdSchema = Schema.NonEmptyString;
const FiniteNumberSchema = Schema.Finite;

/**
 * Portable wire contract for all dynamic (Schema.Unknown) positions, including
 * parameter values, rows, action payloads and delta contents: JSON primitives
 * with finite numbers, dense arrays, and plain string-keyed JSON objects.
 * Applications must encode richer nested values (bigint, Uint8Array, Option,
 * Date, undefined, etc.) before sending and decode them at the receiving end.
 * Other values are transport-specific and may be rejected or lose information.
 * Explicitly typed fields such as watermarks retain their schema representation.
 */
export const ParamsSchema = Schema.Record(
  Schema.String,
  Schema.Array(Schema.Unknown),
);

export const MutationOpSchema = Schema.Literals(["insert", "update", "delete"]);
export const PresenceOpSchema = Schema.Literals(["join", "update", "leave"]);
export const BaseVersionSchema = Schema.Union([
  Schema.String,
  FiniteNumberSchema,
]);

export const SubscribeWindowSchema = Schema.Struct({
  requestId: FiniteNumberSchema,
  limit: FiniteNumberSchema,
});

export const BatchMutationOpSchema = Schema.Struct({
  table: NonEmptyIdSchema,
  op: Schema.Literals(["insert", "update", "delete", "atomic"]),
  key: Schema.String,
  row: Schema.optionalKey(Schema.Unknown),
  baseVersion: Schema.optionalKey(BaseVersionSchema),
  baseClientSeq: Schema.optionalKey(FiniteNumberSchema),
});

export const SubscribeMessageSchema = Schema.Struct({
  type: Schema.Literal("subscribe"),
  cutId: NonEmptyIdSchema,
  view: NonEmptyIdSchema,
  params: ParamsSchema,
  paramEpoch: Schema.optionalKey(FiniteNumberSchema),
  planFingerprint: Schema.optionalKey(Schema.String),
  routeResume: Schema.optionalKey(Schema.String),
  priority: Schema.optionalKey(PrioritySchema),
  clientId: Schema.optionalKey(Schema.String),
  window: Schema.optionalKey(SubscribeWindowSchema),
  projectionReuse: Schema.optionalKey(Schema.Struct({
    source: Schema.optionalKey(NonEmptyIdSchema),
    revision: Schema.optionalKey(NonEmptyIdSchema),
    key: Schema.optionalKey(Schema.String),
    parts: Schema.optionalKey(Schema.Array(Schema.Struct({
      source: NonEmptyIdSchema,
      revision: NonEmptyIdSchema,
      fields: Schema.Array(NonEmptyIdSchema),
    }))),
  })),
});

export const UpdateParamsMessageSchema = Schema.Struct({
  type: Schema.Literal("updateParams"),
  cutId: NonEmptyIdSchema,
  params: ParamsSchema,
  paramEpoch: Schema.optionalKey(FiniteNumberSchema),
  limit: Schema.optionalKey(FiniteNumberSchema),
  clientId: Schema.optionalKey(Schema.String),
});

export const SetLimitMessageSchema = Schema.Struct({
  type: Schema.Literal("setLimit"),
  cutId: NonEmptyIdSchema,
  limit: FiniteNumberSchema,
  paramEpoch: Schema.optionalKey(FiniteNumberSchema),
  requestId: Schema.optionalKey(FiniteNumberSchema),
  priority: Schema.optionalKey(PrioritySchema),
  clientId: Schema.optionalKey(Schema.String),
});

export const SetPriorityMessageSchema = Schema.Struct({
  type: Schema.Literal("setPriority"),
  cutId: NonEmptyIdSchema,
  paramEpoch: Schema.optionalKey(FiniteNumberSchema),
  priority: PrioritySchema,
  clientId: Schema.optionalKey(Schema.String),
});

export const UnsubscribeMessageSchema = Schema.Struct({
  type: Schema.Literal("unsubscribe"),
  cutId: NonEmptyIdSchema,
  clientId: Schema.optionalKey(Schema.String),
});

export const PresenceMessageSchema = Schema.Struct({
  type: Schema.Literal("presence"),
  room: NonEmptyIdSchema,
  peerId: NonEmptyIdSchema,
  op: PresenceOpSchema,
  data: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});

export const ResyncMessageSchema = Schema.Struct({
  type: Schema.Literal("resync"),
  lastWatermark: Schema.String,
});

export const MutateMessageSchema = Schema.Struct({
  type: Schema.Literal("mutate"),
  clientSeq: FiniteNumberSchema,
  clientId: Schema.optionalKey(Schema.String),
  table: NonEmptyIdSchema,
  op: MutationOpSchema,
  key: Schema.String,
  row: Schema.optionalKey(Schema.Unknown),
  baseVersion: Schema.optionalKey(BaseVersionSchema),
  baseClientSeq: Schema.optionalKey(FiniteNumberSchema),
});

export const MutateBatchMessageSchema = Schema.Struct({
  type: Schema.Literal("mutateBatch"),
  clientSeq: FiniteNumberSchema,
  clientId: Schema.optionalKey(Schema.String),
  ops: Schema.Array(BatchMutationOpSchema),
});

export const ActionMessageSchema = Schema.Struct({
  type: Schema.Literal("action"),
  clientSeq: FiniteNumberSchema,
  clientId: Schema.optionalKey(Schema.String),
  action: NonEmptyIdSchema,
  input: Schema.optionalKey(Schema.Unknown),
  idempotent: Schema.optionalKey(Schema.Boolean),
});

/** Canonical Effect Schema covering all 10 ClientMessage variants. */
export const ClientMessageSchema = Schema.Union([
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
]);

/** Canonical Effect Schema for ServerMessage reusing DeltaFrameSchema from @doeixd/uivm-core. */
export const ServerMessageSchema = Schema.Struct({
  type: Schema.Literal("frame"),
  frame: DeltaFrameSchema,
});

const ServerMessageWireCodec = Schema.toCodecJson(ServerMessageSchema);
const checkClientMessage = Schema.is(ClientMessageSchema);
const decodeClientMessageSync = Schema.decodeUnknownSync(ClientMessageSchema);
const decodeServerMessageSync = Schema.decodeUnknownSync(ServerMessageWireCodec);

/** Runtime type guard validating all 10 ClientMessage variants. */
export const isValidClientMessage = (value: unknown): value is ClientMessage =>
  checkClientMessage(value);

/** Decodes and validates an untrusted value into a ClientMessage. */
export const decodeClientMessage = (input: unknown): ClientMessage =>
  decodeClientMessageSync(input) as ClientMessage;

/** Decodes and validates a wire-encoded value into a ServerMessage (hydrating BigInt & AsyncResult). */
export const decodeServerMessage = (input: unknown): ServerMessage =>
  decodeServerMessageSync(input) as ServerMessage;
