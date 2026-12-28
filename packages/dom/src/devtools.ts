/**
 * Zero-dependency mountable DevTools overlay (`@doeixd/uivm/devtools`), built
 * directly with `@doeixd/uivm-dom`'s `h` proxy and SolidJS 2.0 signals.
 *
 * Powered by `client.inspect()` and `client.subscribeEvents()` — tree-shaken
 * completely out of production bundles unless explicitly imported.
 */
import { createSignal } from "solid-js";
import { flush, h, mount, type MountHandle } from "./index.js";

export interface DevtoolsClientEvent {
  readonly type: string;
  readonly cutId?: string;
  readonly view?: string;
  readonly watermark?: bigint;
  readonly deltaCount?: number;
  readonly clientSeq?: number;
  readonly table?: string;
  readonly op?: string;
  readonly key?: string;
  readonly action?: string;
  readonly ok?: boolean;
  readonly conflict?: boolean;
  readonly errorTag?: string;
  readonly fromPreload?: boolean;
}

export interface DevtoolsCutSnapshot {
  readonly cutId: string;
  readonly view: string;
  readonly params: Record<string, readonly unknown[]>;
  readonly watermark: bigint;
  readonly plan: {
    readonly root: string;
    readonly placement: string;
    readonly params: readonly { readonly key: string; readonly table: string; readonly column: string }[];
    readonly server: {
      readonly joins: readonly unknown[];
      readonly includes: readonly unknown[];
      readonly limit?: { readonly count: number; readonly overscan: number };
    };
    readonly client: {
      readonly joins: readonly unknown[];
      readonly includes: readonly unknown[];
    };
  };
  readonly stats: {
    readonly active: boolean;
    readonly visible: number;
    readonly nestedStreams: number;
    readonly nestedEntries: number;
    readonly mirrorRows: number;
  };
}

export interface DevtoolsDerivedSnapshot {
  readonly name: string;
  readonly kind: "view" | "value";
  readonly sources: readonly string[];
  readonly visible?: number;
}

export interface DevtoolsStatusSnapshot {
  readonly online: boolean;
  readonly queuedMutations: number;
  readonly pendingMutations: number;
  readonly activeCuts: number;
  readonly watermark: bigint;
}

export interface DevtoolsLocalTableDetail {
  readonly name: string;
  readonly rows: number;
  readonly persist: boolean | string;
  readonly broadcast: boolean;
  readonly singleton: boolean;
}

export interface DevtoolsInspectSnapshot {
  readonly lastWatermark: bigint;
  readonly status?: DevtoolsStatusSnapshot;
  readonly activeCuts: readonly DevtoolsCutSnapshot[];
  readonly derivedViews?: readonly DevtoolsDerivedSnapshot[];
  readonly pendingMutations: readonly {
    readonly clientSeq: number;
    readonly table: string;
    readonly op: string;
    readonly key: string;
  }[];
  readonly localTables: Readonly<Record<string, number>>;
  readonly localTableDetails?: readonly DevtoolsLocalTableDetail[];
  readonly preloadCount: number;
}

export interface DevtoolsClientLike {
  inspect(): DevtoolsInspectSnapshot;
  subscribeEvents?(listener: (event: DevtoolsClientEvent) => void): () => void;
  readonly status?: {
    subscribe(listener: (status: DevtoolsStatusSnapshot) => void): () => void;
  };
}

export interface MountDevtoolsOptions {
  /** DOM target to append the overlay into (defaults to `document.body`). */
  readonly target?: Element | string;
  /** Open the drawer initially. Defaults to `false` (floating pill). */
  readonly initiallyOpen?: boolean;
  /** Maximum rolling event waterfall entries. Defaults to `100`. */
  readonly maxEvents?: number;
  /** Corner position of the floating pill/drawer. Defaults to `"bottom-right"`. */
  readonly position?: "bottom-right" | "bottom-left";
}

export interface DevtoolsHandle {
  /** Force a snapshot refresh from `client.inspect()`. */
  refresh(): void;
  /** Toggle drawer open/closed state. */
  setOpen(open: boolean): void;
  /** Current open state. */
  isOpen(): boolean;
  /** Remove the overlay and detach all listeners. */
  unmount(): void;
}

interface RecordedEvent {
  readonly id: number;
  readonly time: string;
  readonly event: DevtoolsClientEvent;
}

function summarizeEvent(event: DevtoolsClientEvent): string {
  switch (event.type) {
    case "cut:mount":
      return `${event.view ?? ""} (${event.cutId ?? ""})${event.fromPreload ? " [preloaded]" : ""}`;
    case "cut:frame":
      return `${event.view ?? event.cutId ?? ""} Δ${event.deltaCount ?? 0} @wm ${String(event.watermark ?? 0n)}`;
    case "cut:params":
      return `${event.view ?? event.cutId ?? ""}`;
    case "cut:dispose":
      return `${event.view ?? event.cutId ?? ""}`;
    case "mutation:send":
      return `#${event.clientSeq ?? "?"} ${event.op ?? ""} ${event.table ?? ""}:${event.key ?? ""}`;
    case "mutation:ack": {
      const outcome = event.ok
        ? "OK"
        : event.conflict || event.errorTag === "IvmConflictError"
          ? "CONFLICT"
          : "REJECT";
      return `#${event.clientSeq ?? "?"} ${outcome} ${event.table ?? ""}:${event.key ?? ""} @wm ${String(event.watermark ?? 0n)}`;
    }
    case "action:send":
      return `#${event.clientSeq ?? "?"} ${event.action ?? ""}`;
    case "action:ack": {
      const outcome = event.ok
        ? "OK"
        : event.errorTag
          ? `ERR:${event.errorTag}`
          : "REJECT";
      return `#${event.clientSeq ?? "?"} ${outcome} ${event.action ?? ""} @wm ${String(event.watermark ?? 0n)}`;
    }
    case "session:reset":
      return "Session reset & caches cleared";
    default:
      return JSON.stringify(event);
  }
}

function eventTypeColor(event: DevtoolsClientEvent): string {
  if (event.type === "session:reset") return "#fbbf24";
  if (event.type === "action:send") return "#c084fc";
  if (event.type === "action:ack") return event.ok ? "#a78bfa" : "#f87171";
  if (event.type === "mutation:ack" && event.ok === false) return "#f87171";
  return "#38bdf8";
}

export function mountDevtools(
  client: DevtoolsClientLike,
  options: MountDevtoolsOptions = {},
): DevtoolsHandle {
  const target = options.target ?? document.body;
  const maxEvents = Math.max(10, options.maxEvents ?? 100);
  const pos = options.position ?? "bottom-right";

  let eventSeq = 0;
  let setSnapshot!: (next: DevtoolsInspectSnapshot) => void;
  let setEvents!: (updater: (prev: readonly RecordedEvent[]) => readonly RecordedEvent[]) => void;
  let setOpenState!: (open: boolean) => void;
  let getOpenState!: () => boolean;
  let setTab!: (tab: "cuts" | "events" | "state") => void;

  const refresh = () => {
    setSnapshot(client.inspect());
    flush();
  };

  let unsubEvents: (() => void) | undefined;
  let unsubStatus: (() => void) | undefined;
  const mountHandle: MountHandle = mount(target, () => {
    const [open, _setOpen] = createSignal(Boolean(options.initiallyOpen));
    const [tab, _setTab] = createSignal<"cuts" | "events" | "state">("cuts");
    const [snapshot, _setSnapshot] = createSignal<DevtoolsInspectSnapshot>(client.inspect(), {
      equals: false,
    });
    const [events, _setEvents] = createSignal<readonly RecordedEvent[]>([], { equals: false });

    setOpenState = _setOpen;
    getOpenState = open;
    setTab = _setTab;
    setSnapshot = _setSnapshot;
    setEvents = _setEvents;

    const sideStyle = pos === "bottom-left" ? { left: "14px" } : { right: "14px" };

    return h.div(
      [
        h.Attr("data-uivm-devtools", "true"),
        h.Style({
          position: "fixed",
          bottom: "14px",
          ...sideStyle,
          zIndex: "999999",
          fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
          fontSize: "12px",
          color: "#e2e8f0",
        }),
      ],
      [
        h.when(
          () => !open(),
          () =>
            h.button(
              [
                h.Type("button"),
                h.Attr("data-uivm-devtools-toggle", "true"),
                h.OnClick(() => {
                  _setSnapshot(client.inspect());
                  _setOpen(true);
                  flush();
                }),
                h.Style({
                  background: "#0f172a",
                  color: "#38bdf8",
                  border: "1px solid #334155",
                  borderRadius: "999px",
                  padding: "6px 12px",
                  cursor: "pointer",
                  fontFamily: "inherit",
                  fontSize: "12px",
                  boxShadow: "0 6px 20px rgba(0,0,0,0.35)",
                }),
              ],
              [
                h.text(() => {
                  const s = snapshot();
                  const st = s.status;
                  const conn = st && !st.online ? `OFFLINE (${st.queuedMutations}q) • ` : "";
                  const derived = (s.derivedViews?.length ?? 0) > 0 ? ` +${s.derivedViews!.length} derived` : "";
                  return `uivm • ${conn}wm:${s.lastWatermark.toString()} • ${s.activeCuts.length} cuts${derived} • ${s.pendingMutations.length} pending`;
                }),
              ],
            ),
          () =>
            h.div(
              [
                h.Attr("data-uivm-devtools-panel", "true"),
                h.Style({
                  width: "420px",
                  maxWidth: "92vw",
                  maxHeight: "65vh",
                  display: "flex",
                  flexDirection: "column",
                  background: "#0f172a",
                  border: "1px solid #334155",
                  borderRadius: "10px",
                  boxShadow: "0 12px 32px rgba(0,0,0,0.45)",
                  overflow: "hidden",
                }),
              ],
              [
                // Header
                h.div(
                  [
                    h.Style({
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      padding: "8px 10px",
                      background: "#1e293b",
                      borderBottom: "1px solid #334155",
                    }),
                  ],
                  [
                    h.span([h.Style({ fontWeight: "700", color: "#38bdf8" })], [
                      h.text(() => `uivm devtools • wm:${snapshot().lastWatermark.toString()}`),
                    ]),
                    h.div([h.Style({ display: "flex", gap: "6px" })], [
                      h.button(
                        [
                          h.Type("button"),
                          h.Attr("data-uivm-devtools-refresh", "true"),
                          h.OnClick(() => refresh()),
                          h.Style({
                            background: "#334155",
                            color: "#e2e8f0",
                            border: "none",
                            borderRadius: "4px",
                            padding: "2px 8px",
                            cursor: "pointer",
                            fontFamily: "inherit",
                            fontSize: "11px",
                          }),
                        ],
                        ["Refresh"],
                      ),
                      h.button(
                        [
                          h.Type("button"),
                          h.Attr("data-uivm-devtools-close", "true"),
                          h.OnClick(() => {
                            _setOpen(false);
                            flush();
                          }),
                          h.Style({
                            background: "transparent",
                            color: "#94a3b8",
                            border: "none",
                            cursor: "pointer",
                            fontFamily: "inherit",
                            fontSize: "13px",
                          }),
                        ],
                        ["✕"],
                      ),
                    ]),
                  ],
                ),
                // Tabs
                h.div(
                  [
                    h.Style({
                      display: "flex",
                      gap: "4px",
                      padding: "6px 10px",
                      borderBottom: "1px solid #1e293b",
                    }),
                  ],
                  (["cuts", "events", "state"] as const).map((tabKey) =>
                    h.button(
                      [
                        h.Type("button"),
                        h.Attr("data-uivm-devtools-tab", tabKey),
                        h.OnClick(() => {
                          setTab(tabKey);
                          flush();
                        }),
                        h.Style(() => ({
                          background: tab() === tabKey ? "#0284c7" : "#1e293b",
                          color: tab() === tabKey ? "#ffffff" : "#94a3b8",
                          border: "none",
                          borderRadius: "4px",
                          padding: "3px 8px",
                          cursor: "pointer",
                          fontFamily: "inherit",
                          fontSize: "11px",
                        })),
                      ],
                      [
                        h.text(() => {
                          if (tabKey === "cuts") {
                            const d = snapshot().derivedViews?.length ?? 0;
                            return d > 0
                              ? `Cuts (${snapshot().activeCuts.length}+${d})`
                              : `Cuts (${snapshot().activeCuts.length})`;
                          }
                          if (tabKey === "events") return `Events (${events().length})`;
                          return `State (${snapshot().pendingMutations.length} pending)`;
                        }),
                      ],
                    ),
                  ),
                ),
                // Body
                h.div(
                  [
                    h.Style({
                      padding: "8px 10px",
                      overflowY: "auto",
                      maxHeight: "340px",
                      lineHeight: "1.45",
                    }),
                  ],
                  [
                    () => {
                      const activeTab = tab();
                      const snap = snapshot();
                      if (activeTab === "cuts") {
                        const derived = snap.derivedViews ?? [];
                        if (snap.activeCuts.length === 0 && derived.length === 0) {
                          return h.div([h.Style({ color: "#94a3b8" })], ["No active cuts."]);
                        }
                        return [
                          ...snap.activeCuts.map((cut) =>
                            h.div(
                              [
                                h.Attr("data-uivm-cut", cut.cutId),
                                h.Style({
                                  padding: "6px 8px",
                                  marginBottom: "6px",
                                  background: "#1e293b",
                                  borderRadius: "6px",
                                  border: "1px solid #334155",
                                }),
                              ],
                              [
                                h.div([h.Style({ fontWeight: "700", color: "#f8fafc" })], [
                                  `${cut.view} (${cut.cutId})`,
                                ]),
                                h.div([h.Style({ color: "#94a3b8", fontSize: "11px" })], [
                                  `root=${cut.plan.root} • placement=${cut.plan.placement} • wm=${cut.watermark.toString()} • rows=${cut.stats.visible} • nested=${cut.stats.nestedStreams}`,
                                ]),
                                h.div([h.Style({ color: "#7dd3fc", fontSize: "11px" })], [
                                  `server[joins:${cut.plan.server.joins.length}, inc:${cut.plan.server.includes.length}${cut.plan.server.limit ? `, limit:${cut.plan.server.limit.count}+${cut.plan.server.limit.overscan}` : ""}] | client[joins:${cut.plan.client.joins.length}, inc:${cut.plan.client.includes.length}]`,
                                ]),
                              ],
                            ),
                          ),
                          ...(derived.length > 0
                            ? [
                                h.div(
                                  [
                                    h.Style({
                                      fontWeight: "700",
                                      color: "#c084fc",
                                      marginTop: "6px",
                                      marginBottom: "4px",
                                      fontSize: "11px",
                                    }),
                                  ],
                                  [`Derived (${derived.length} • 0 server cuts)`],
                                ),
                                ...derived.map((d) =>
                                  h.div(
                                    [
                                      h.Attr("data-uivm-derived", d.name),
                                      h.Style({
                                        padding: "5px 8px",
                                        marginBottom: "5px",
                                        background: "#1e1b4b",
                                        borderRadius: "6px",
                                        border: "1px solid #4c1d95",
                                      }),
                                    ],
                                    [
                                      h.div([h.Style({ fontWeight: "700", color: "#e9d5ff" })], [
                                        `${d.name} [${d.kind === "value" ? "derived value" : "derived view"}]`,
                                      ]),
                                      h.div([h.Style({ color: "#c4b5fd", fontSize: "11px" })], [
                                        `from: ${d.sources.join(", ") || "local"}${d.visible !== undefined ? ` • rows=${d.visible}` : ""}`,
                                      ]),
                                    ],
                                  ),
                                ),
                              ]
                            : []),
                        ];
                      }
                      if (activeTab === "events") {
                        const list = events();
                        if (list.length === 0) {
                          return h.div([h.Style({ color: "#94a3b8" })], ["No events yet."]);
                        }
                        return list.map((item) =>
                          h.div(
                            [
                              h.Attr("data-uivm-event", item.event.type),
                              h.Style({
                                display: "flex",
                                gap: "6px",
                                padding: "2px 0",
                                borderBottom: "1px solid #1e293b",
                                fontSize: "11px",
                              }),
                            ],
                            [
                              h.span([h.Style({ color: "#64748b" })], [item.time]),
                              h.span([h.Style({ color: eventTypeColor(item.event), fontWeight: "600" })], [item.event.type]),
                              h.span([h.Style({ color: "#cbd5e1" })], [summarizeEvent(item.event)]),
                            ],
                          ),
                        );
                      }
                      const st = snap.status;
                      const localDetails = snap.localTableDetails;
                      return h.div([], [
                        ...(st
                          ? [
                              h.div(
                                [
                                  h.Attr("data-uivm-devtools-status", st.online ? "online" : "offline"),
                                  h.Style({
                                    padding: "5px 8px",
                                    marginBottom: "8px",
                                    borderRadius: "6px",
                                    background: st.online ? "#052e16" : "#451a03",
                                    border: `1px solid ${st.online ? "#166534" : "#92400e"}`,
                                    color: st.online ? "#86efac" : "#fcd34d",
                                    fontSize: "11px",
                                  }),
                                ],
                                [
                                  `${st.online ? "ONLINE" : "OFFLINE"} • queued=${st.queuedMutations} • pending=${st.pendingMutations} • cuts=${st.activeCuts} • preloads=${snap.preloadCount}`,
                                ],
                              ),
                            ]
                          : []),
                        h.div([h.Style({ fontWeight: "700", marginBottom: "4px" })], [
                          `Pending mutations (${snap.pendingMutations.length})`,
                        ]),
                        snap.pendingMutations.length === 0
                          ? h.div([h.Style({ color: "#94a3b8", marginBottom: "8px" })], ["None"])
                          : snap.pendingMutations.map((m) =>
                              h.div([h.Style({ fontSize: "11px", color: "#fbbf24" })], [
                                `#${m.clientSeq} ${m.op} ${m.table}:${m.key}`,
                              ]),
                            ),
                        h.div([h.Style({ fontWeight: "700", marginTop: "8px", marginBottom: "4px" })], [
                          "Local tables",
                        ]),
                        ...(localDetails
                          ? localDetails.map((t) => {
                              const tags = [
                                t.singleton ? "singleton" : "",
                                t.persist ? (typeof t.persist === "string" ? `persist:${t.persist}` : "persist") : "",
                                t.broadcast ? "broadcast" : "",
                              ].filter(Boolean);
                              return h.div(
                                [
                                  h.Attr("data-uivm-local-table", t.name),
                                  h.Style({ fontSize: "11px", color: "#a7f3d0" }),
                                ],
                                [
                                  `${t.name}: ${t.rows} row(s)${tags.length > 0 ? ` [${tags.join(", ")}]` : ""}`,
                                ],
                              );
                            })
                          : Object.entries(snap.localTables).map(([name, count]) =>
                              h.div([h.Style({ fontSize: "11px", color: "#a7f3d0" })], [
                                `${name}: ${count} row(s)`,
                              ]),
                            )),
                      ]);
                    },
                  ],
                ),
              ],
            ),
        ),
      ],
    );
  });

  if (client.subscribeEvents) {
    let pendingRecords: RecordedEvent[] = [];
    let scheduled = false;
    let disposed = false;
    const rawUnsub = client.subscribeEvents((event) => {
      const now = new Date();
      const time = now.toISOString().slice(11, 23);
      pendingRecords.push({ id: ++eventSeq, time, event });
      if (scheduled) return;
      scheduled = true;
      // Defer reactive writes & flush to a microtask so synchronous client events
      // emitted during Solid 2.0 effect callbacks / mount cleanups never trigger
      // [FLUSH_IN_EFFECT_CALLBACK] or [REACTIVE_WRITE_IN_OWNED_SCOPE].
      queueMicrotask(() => {
        scheduled = false;
        if (disposed) return;
        const batch = pendingRecords.splice(0);
        if (batch.length > 0) {
          setEvents((prev) => {
            const next = [...batch.reverse(), ...prev];
            return next.length > maxEvents ? next.slice(0, maxEvents) : next;
          });
        }
        setSnapshot(client.inspect());
        flush();
      });
    });
    unsubEvents = () => {
      disposed = true;
      pendingRecords = [];
      rawUnsub();
    };
  }

  if (client.status && typeof client.status.subscribe === "function") {
    let statusScheduled = false;
    let statusDisposed = false;
    const rawUnsub = client.status.subscribe(() => {
      if (statusScheduled || statusDisposed) return;
      statusScheduled = true;
      queueMicrotask(() => {
        statusScheduled = false;
        if (statusDisposed) return;
        setSnapshot(client.inspect());
        flush();
      });
    });
    unsubStatus = () => {
      statusDisposed = true;
      rawUnsub();
    };
  }

  return {
    refresh,
    setOpen(next: boolean) {
      if (next) setSnapshot(client.inspect());
      setOpenState(next);
      flush();
    },
    isOpen: () => getOpenState(),
    unmount() {
      try {
        unsubEvents?.();
      } catch {
        /* ignore */
      }
      try {
        unsubStatus?.();
      } catch {
        /* ignore */
      }
      unsubEvents = undefined;
      unsubStatus = undefined;
      mountHandle.unmount();
    },
  };
}
