import { AsyncResult, createLiveValue, type Entry } from "@doeixd/uivm-core";
import { inferListDetail, type ListDetailDef, type PreviewOf } from "./list-detail.js";
import { defaultSchedulerClock, type SchedulerClock } from "./scheduler.js";
import type { MountedView } from "./client.js";
import type { ViewDef } from "./query.js";
import type { ViewRowOf } from "./surface.js";
import type { ListDetailBinding } from "./list-detail-warming.js";

type AnyView = ViewDef<any, any>;

type Navigation = ListDetailDef<any, any, any>;
type Params = Readonly<Record<string, unknown>>;
type DetailRow<N extends Navigation> = ViewRowOf<N["detail"]>;

export interface ResolveDetailOptions<N extends Navigation> {
  /** Borrowed route or hook mount. Disposing the resolver never disposes it. */
  readonly target: MountedView<DetailRow<N>>;
  readonly params: () => Params;
  readonly source?: MountedView<ViewRowOf<N["list"]>>;
}

export interface DetailCoverage {
  readonly state: "absent" | "preview" | "validating" | "ready" | "terminal";
  readonly fields: readonly string[];
  readonly source?: string;
  readonly freshness?: "live" | "stale";
  readonly reason?: string;
}

export interface ResolvedDetail<N extends Navigation> {
  preview(): PreviewOf<N> | undefined;
  value(): DetailRow<N> | undefined;
  ready(): boolean;
  /** Reissue a failed exact read with a fresh epoch. Never replays a write. */
  retry(): boolean;
  coverage(): DetailCoverage;
  field<K extends keyof DetailRow<N>>(key: K):
    | { readonly available: false }
    | { readonly available: true; readonly value: DetailRow<N>[K] };
  dispose(): void;
}

export type AutoDetail<D extends AnyView> = ListDetailDef<AnyView, D, Partial<ViewRowOf<D>>>;

/** Internal, client-owned identity. Surface wrappers borrow the same one handle. */
export interface DetailMount extends MountedView<any> {
  readonly rootMeta: { readonly name: string };
  detailPhysical(): DetailMount;
  resubscribe(): void;
  detailPhase(): "waiting" | "confirmed" | "failed" | "disposed";
  detailEntry(key: string): Entry<any, unknown> | undefined;
}

function signal() {
  let revision = 0;
  const listeners = new Set<(n: number) => void>();
  return {
    track: createLiveValue(() => revision, fn => (listeners.add(fn), () => listeners.delete(fn))),
    invalidate() {
      if (!listeners.size) return;
      ++revision;
      for (const fn of [...listeners]) fn(revision);
    },
  };
}

interface Handoff {
  source: DetailMount;
  detail: AnyView;
  params: Params;
  key: string;
  release(): void;
}

function matchesParams(view: AnyView, target: DetailMount, params: Params): boolean {
  const mounted = target.params();
  return view.plan.params.every(p => {
    const actual = mounted[p.key];
    const expected = Object.hasOwn(params, p.column) ? params[p.column] : params[p.key];
    if (Array.isArray(expected) && expected.length !== 1) return false;
    return actual?.length === 1 && actual[0] === (Array.isArray(expected) ? expected[0] : expected);
  });
}

/** Index physical mounts, never their rows. Lookups read the existing keyed stream.
 * Signals and row subscriptions are created only for observed detail reads. */
export class DetailIndex {
  readonly #delegates = new WeakMap<object, () => DetailMount | undefined>();
  readonly #tables = new Map<string, Map<AnyView, Set<DetailMount>>>();
  readonly #holds = new Set<Handoff>();
  readonly #deferred = new Set<DetailMount>();
  readonly #phases = new WeakMap<DetailMount, ReturnType<typeof signal>>();
  readonly #change = signal();
  readonly #bindings = new Set<ListDetailBinding<any>>();
  readonly #resolvers = new Set<{ view: string; coverage: DetailCoverage }>();
  #resetting = false;
  constructor(
    private readonly mounts: ReadonlyMap<string, DetailMount>,
    private readonly online: () => boolean,
    private readonly clock: SchedulerClock = defaultSchedulerClock,
  ) {}

  register(runtime: DetailMount) {
    const name = runtime.rootMeta.name;
    let views = this.#tables.get(name);
    if (!views) this.#tables.set(name, views = new Map());
    let group = views.get(runtime.view);
    if (!group) views.set(runtime.view, group = new Set());
    if (!group.has(runtime)) {
      group.add(runtime);
      this.#change.invalidate();
    }
  }

  unregister(runtime: DetailMount) {
    const name = runtime.rootMeta.name;
    const views = this.#tables.get(name);
    const group = views?.get(runtime.view);
    if (group?.delete(runtime)) {
      if (!group.size) views!.delete(runtime.view);
      if (!views!.size) this.#tables.delete(name);
      this.#change.invalidate();
    }
    this.#phases.get(runtime)?.invalidate();
  }

  // Compiled merged cuts expose a logical handle whose physical owner may change.
  delegate(handle: MountedView<any>, current: () => DetailMount | undefined) {
    this.#delegates.set(handle.one, current);
  }

  #owned(mounted: MountedView<any>, view: AnyView): DetailMount | undefined {
    const delegate = this.#delegates.get(mounted.one)?.();
    if (delegate && delegate.view === view) return delegate;
    const runtime = this.mounts.get(mounted.cutId);
    return runtime?.one === mounted.one && runtime.view === view ? runtime : undefined;
  }

  #track(runtime: DetailMount) {
    const physical = runtime.detailPhysical();
    if (physical !== runtime) this.#track(physical);
    let phase = this.#phases.get(runtime);
    if (!phase) this.#phases.set(runtime, phase = signal());
    phase.track();
  }

  transition(runtime: DetailMount) {
    this.#phases.get(runtime)?.invalidate();
    if (!this.#holds.size || runtime.detailPhase() === "waiting" ||
        !this.#tables.get(runtime.rootMeta.name)?.get(runtime.view)?.has(runtime)) return;
    for (const hold of this.#holds) {
      if (hold.detail === runtime.view && matchesParams(hold.detail, runtime, hold.params)) hold.release();
    }
  }

  /** Release the actual list mount only after its last pending navigation. */
  deferDispose(runtime: DetailMount): boolean {
    for (const hold of this.#holds) {
      if (hold.source !== runtime) continue;
      this.#deferred.add(runtime);
      this.#change.invalidate();
      return true;
    }
    return false;
  }

  handoff(def: Navigation, mounted: MountedView<any>, row: any, handoffMs = 15_000) {
    const miss = { eligible: false, release() {} };
    if (this.#resetting || def.projection.reason) return miss;
    const source = this.#owned(mounted, def.list);
    if (!source || source.detailPhysical() !== source || source.detailPhase() !== "confirmed") return miss;
    const params = def.params(row);
    const key = def.projection.key(params);
    if (key === undefined) return miss;
    const entry = source.detailEntry(key);
    if (!entry || !AsyncResult.isSuccess(entry) || entry.waiting || !def.projection.project(entry.value, params)) return miss;

    let timer: unknown;
    const hold: Handoff = {
      source, detail: def.detail, key, params,
      release: () => {
        if (!this.#holds.delete(hold)) return;
        this.clock.clearTimeout(timer);
        if (this.#deferred.delete(source)) source.dispose();
        this.#change.invalidate();
      },
    };
    this.#holds.add(hold);
    timer = this.clock.setTimeout(hold.release, Math.min(30_000, Math.max(0, handoffMs)));
    if (this.#holds.size > 8) this.#holds.values().next().value?.release();
    this.#change.invalidate();
    return { eligible: true, release: hold.release };
  }

  clear() {
    for (const hold of [...this.#holds]) hold.release();
    this.#change.invalidate();
  }

  own(binding: ListDetailBinding<any>) { this.#bindings.add(binding); }
  forget(binding: ListDetailBinding<any>) { this.#bindings.delete(binding); }

  /** Never evaluate accessors from the inspector or retain rows/route params. */
  inspect() {
    return {
      resolvers: Array.from(this.#resolvers, item => ({ ...item })),
      bindings: Array.from(this.#bindings, binding => binding.inspect()),
    };
  }

  reset(dispose = false) {
    this.#resetting = true;
    this.clear();
    for (const binding of [...this.#bindings]) {
      if (dispose) binding.dispose();
      else binding.clear();
    }
    if (dispose) {
      this.#bindings.clear();
      this.#resolvers.clear();
    } else {
      for (const resolver of this.#resolvers) resolver.coverage = { state: "absent", fields: [] };
    }
  }

  resume() {
    this.#resetting = false;
    this.#change.invalidate();
  }

  resolve<N extends Navigation>(view: AnyView, options: ResolveDetailOptions<N>, def?: N): ResolvedDetail<N> {
    const stopped = signal();
    let disposed = false;
    let previous: { source: WeakRef<DetailMount>; relation: Navigation } | undefined;
    type Snapshot = { preview?: any; value?: any; coverage: DetailCoverage };
    // Each resolver observes only its selected key. A sibling edit cannot notify it.
    const reads = new WeakMap<DetailMount, { key: string; track: () => number }>();
    const read = (mount: DetailMount, key: string) => {
      let cached = reads.get(mount);
      if (!cached || cached.key !== key) {
        let revision = 0;
        const track = createLiveValue(() => revision, fn => mount.rows.subscribe(deltas => {
          if (deltas.some(d => d.path[0] === key)) fn(++revision);
        }));
        reads.set(mount, cached = { key, track });
      }
      cached.track();
      return mount.detailEntry(key);
    };
    const compute = (): Snapshot => {
      stopped.track();
      const target = this.#owned(options.target, view);
      if (this.#resetting) this.#change.track();
      if (disposed || !target || this.#resetting) {
        return { coverage: { state: "absent", fields: [], reason: "stale-generation" } };
      }
      this.#track(target);
      const params = options.params();
      const matching = matchesParams(view, target, params);
      if (!matching) return { coverage: { state: "validating", fields: [], reason: "params-mismatch" } };
      const phase = target.detailPhase();
      if (phase === "failed") return { coverage: { state: "terminal", fields: [], reason: "target-failed" } };
      const freshness = this.online() ? "live" : "stale";
      if (phase === "confirmed") {
        previous = undefined;
        const key = def?.projection.key(params);
        const entry = key === undefined ? target.one() : read(target, key);
        if (!entry) return { coverage: { state: "ready", fields: [], source: view.name, freshness, reason: "empty" } };
        if (!AsyncResult.isSuccess(entry)) return { coverage: { state: "terminal", fields: [], reason: "row-failed" } };
        const value = entry.value;
        const preview = def ? def.projection.project(value, params, "detail") : value;
        return { value, preview, coverage: { state: "ready", fields: Object.keys(value), source: view.name, freshness } };
      }

      this.#change.track();
      let reason = def?.projection.reason;
      const views = this.#tables.get(target.rootMeta.name);
      const trySource = (source: DetailMount, relation: Navigation): Snapshot | undefined => {
        if (source === target || relation.projection.reason) return;
        const key = relation.projection.key(params);
        if (key === undefined) return;
        this.#track(source);
        if (source.detailPhase() !== "confirmed") return;
        const entry = read(source, key);
        if (!entry || !AsyncResult.isSuccess(entry) || entry.waiting) return;
        const preview = relation.projection.project(entry.value, params);
        if (!preview) { reason = "missing-field"; return; }
        // Another compatible fragment can supply the header, but never widen it.
        if (def && !def.projection.fields.every(f => Object.hasOwn(preview, f))) return;
        const fields = def?.projection.fields ?? relation.projection.fields;
        const narrowed = def && def !== relation ? Object.fromEntries(fields.map(k => [k, preview[k]])) : preview;
        if (previous?.source.deref() !== source) previous = { source: new WeakRef(source), relation };
        return { preview: narrowed, coverage: { state: "preview", source: source.view.name, fields, freshness } };
      };
      if (!reason && views) {
        if (def && options.source) {
          const source = this.#owned(options.source, def.list);
          if (source) {
            const result = trySource(source, def);
            if (result) return result;
          }
        } else {
          const preferred = previous?.source.deref();
          if (preferred && previous && !this.#deferred.has(preferred) && views.get(preferred.view)?.has(preferred)) {
            const result = trySource(preferred, previous.relation);
            if (result) return result;
          }
          previous = undefined;
          const candidates = def ? [[def.list, views.get(def.list) ?? []] as const] : views;
          for (const [list, mounts] of candidates) {
            if (list === view) continue;
            const relation = def ?? inferListDetail(list, view);
            if (!relation) continue;
            for (const source of mounts) {
              if (source === preferred || this.#deferred.has(source)) continue;
              const result = trySource(source, relation);
              if (result) return result;
            }
          }
        }
        for (const hold of this.#holds) {
          if (hold.detail !== view) continue;
          const relation = def?.list === hold.source.view ? def : inferListDetail(hold.source.view, view);
          if (!relation || hold.key !== relation.projection.key(params)) continue;
          const result = trySource(hold.source, relation);
          if (result) return result;
        }
      }
      return { coverage: { state: "validating", fields: [], reason: reason ?? "no-coverage" } };
    };
    const observed = { view: view.name, coverage: { state: "absent", fields: [] } as DetailCoverage };
    this.#resolvers.add(observed);
    const snapshot = () => {
      const result = compute();
      observed.coverage = result.coverage;
      return result;
    };
    const initial = this.#owned(options.target, view);
    if (initial && this.#holds.size) this.transition(initial);
    return {
      preview: () => snapshot().preview,
      value: () => snapshot().value,
      ready: () => snapshot().coverage.state === "ready",
      coverage: () => snapshot().coverage,
      retry: () => {
        if (snapshot().coverage.reason !== "target-failed") return false;
        this.#owned(options.target, view)!.detailPhysical().resubscribe();
        return true;
      },
      field(key) {
        const { value, preview } = snapshot();
        const row = value ?? preview;
        return row && Object.hasOwn(row, key) ? { available: true, value: row[key] } : { available: false };
      },
      dispose: () => {
        if (disposed) return;
        disposed = true;
        this.#resolvers.delete(observed);
        stopped.invalidate();
      },
    };
  }
}
