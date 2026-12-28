/**
 * TLA-ts formal model of `@doeixd/uivm` optimistic concurrency (`versionColumn`)
 * WITH causal client-write chaining (`baseClientSeq` + server `lastRowWriter`).
 *
 * Models:
 * - Client A issuing rapid sequential optimistic patches on its own row
 * - Concurrent Client B writing to the same row on the server (including interleaving
 *   BEFORE Client A's first patch!)
 * - Server-side `checkVersionConflict` checking BOTH `actualVersion === baseVersion`
 *   AND (when `baseClientSeq !== undefined`) `lastRowWriter === (clientId, baseClientSeq)`
 *
 * Invariants (BOTH must hold across ALL reachable interleavings):
 * 1. `noSelfConflict`: When no external writer (Client B) has written to the row,
 *    Client A's own sequential optimistic writes NEVER trigger `IvmConflictError`.
 * 2. `noLostExternalUpdate`: If Client B commits a version bump that Client A has NOT
 *    yet observed, Client A's stale chained patches are ALWAYS rejected (never silently overwrite).
 */

type Msg = {
  readonly from: "A" | "B";
  readonly baseVersion: number;
  readonly clientSeq: number;
  readonly baseClientSeq: number; // 0 = none (based on confirmed server version)
};

let serverVersion = 1;
let serverLastWriterFrom: "none" | "A" | "B" = "none";
let serverLastWriterSeq = 0;

let clientAConfirmedVersion = 1;
let clientAChainExpectedVersion = 0; // 0 = no in-flight chain
let clientAChainLastSeq = 0;

let clientASelfConflict = false;
let clientBCommitted = false;
let lostExternalUpdate = false;
let nextSeq = 1;
let wire: Msg[] = [];
let acksForA: Array<{
  readonly ok: boolean;
  readonly clientSeq: number;
  readonly newVersion: number;
}> = [];

const MAX_SEQ = 3;

export const clientAPatch = () => {
  if (nextSeq > MAX_SEQ || wire.length >= 3) return;
  const seq = nextSeq;
  nextSeq += 1;

  let baseVersion: number;
  let baseClientSeq: number;
  if (clientAChainLastSeq > 0) {
    baseVersion = clientAChainExpectedVersion;
    baseClientSeq = clientAChainLastSeq;
  } else {
    baseVersion = clientAConfirmedVersion;
    baseClientSeq = 0;
  }

  clientAChainExpectedVersion = baseVersion + 1;
  clientAChainLastSeq = seq;
  wire = [...wire, { from: "A", baseVersion, clientSeq: seq, baseClientSeq }];
};

export const clientBWrite = () => {
  if (clientBCommitted || wire.length >= 3) return;
  wire = [...wire, { from: "B", baseVersion: serverVersion, clientSeq: 0, baseClientSeq: 0 }];
};

export const serverProcessNext = () => {
  if (wire.length === 0) return;
  const [msg, ...rest] = wire;
  wire = rest;
  if (!msg) return;

  if (msg.from === "B") {
    if (msg.baseVersion === serverVersion) {
      serverVersion += 1;
      serverLastWriterFrom = "B";
      serverLastWriterSeq = 0;
      clientBCommitted = true;
    }
    return;
  }

  // Server `checkVersionConflict` with causal `baseClientSeq` verification!
  const versionMatches = msg.baseVersion === serverVersion;
  const chainMatches =
    msg.baseClientSeq === 0 ||
    (serverLastWriterFrom === "A" && serverLastWriterSeq === msg.baseClientSeq);

  if (!versionMatches || !chainMatches) {
    if (!clientBCommitted) {
      clientASelfConflict = true;
    }
    acksForA = [...acksForA, { ok: false, clientSeq: msg.clientSeq, newVersion: serverVersion }];
  } else {
    // Check whether Client A illegally overwrote an unobserved Client B commit!
    if (
      clientBCommitted &&
      clientAConfirmedVersion < serverVersion &&
      serverLastWriterFrom === "B"
    ) {
      lostExternalUpdate = true;
    }
    serverVersion += 1;
    serverLastWriterFrom = "A";
    serverLastWriterSeq = msg.clientSeq;
    acksForA = [...acksForA, { ok: true, clientSeq: msg.clientSeq, newVersion: serverVersion }];
  }
};

export const clientAReceiveAck = () => {
  if (acksForA.length === 0) return;
  const [ack, ...rest] = acksForA;
  acksForA = rest;
  if (!ack) return;
  if (ack.newVersion > clientAConfirmedVersion) {
    clientAConfirmedVersion = ack.newVersion;
  }
  if (clientAChainLastSeq === ack.clientSeq) {
    clientAChainLastSeq = 0;
    clientAChainExpectedVersion = 0;
  }
};

export const noSelfConflict = (): boolean => !clientASelfConflict;
export const noLostExternalUpdate = (): boolean => !lostExternalUpdate;
