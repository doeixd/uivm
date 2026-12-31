import { getOwner, onCleanup } from "solid-js";

/** Bind priority to an existing mount. The caller still owns its lifetime. */
interface Target {
  setDemand?(end: () => void, visible?: boolean): void;
}

type Listener = (visible: boolean) => void;
type Group = Set<Listener> & { visible?: boolean };
const observers = new WeakMap<Document, {
  observer: IntersectionObserver;
  listeners: Map<Element, Group>;
}>();

function observe(el: Element, notify: Listener) {
  const doc = el.ownerDocument;
  const Observer = doc?.defaultView?.IntersectionObserver ?? globalThis.IntersectionObserver;
  if (!doc || !Observer) return;
  let pool = observers.get(doc);
  if (!pool) {
    const listeners = new Map<Element, Group>();
    const observer = new Observer(entries => {
      for (const e of entries) {
        const group = listeners.get(e.target);
        if (!group) continue;
        group.visible = e.isIntersecting;
        group.forEach(fn => fn(e.isIntersecting));
      }
    });
    observers.set(doc, pool = { listeners, observer });
  }
  const { listeners, observer } = pool;
  let group = listeners.get(el);
  if (!group) {
    listeners.set(el, group = new Set());
    observer.observe(el);
  }
  group.add(notify);
  // A second owner receives no initial browser event for an observed element.
  if (group.visible === false) notify(false);
  return () => {
    if (!group.delete(notify) || group.size) return;
    observer.unobserve(el);
    listeners.delete(el);
    if (!listeners.size) {
      observer.disconnect();
      observers.delete(doc);
    }
  };
}

export function createViewDemand(initial: Target) {
  let current: Target | undefined;
  let visible = true, disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let off: (() => void) | undefined;
  let watch: (() => void) | undefined;
  // Session reset retires this lease. A surviving hook may later bind a new read.
  function release() {
    clearTimeout(timer);
    off?.();
    off = undefined;
    current?.setDemand?.(release);
    current = undefined;
    visible = true;
  }
  function dispose() {
    disposed = true;
    watch = undefined;
    release();
  }
  function retarget(next?: Target) {
    if (disposed || current === next || typeof document === "undefined") return;
    current?.setDemand?.(release);
    current = next;
    current?.setDemand?.(release, visible);
    if (current && !off) watch?.();
  }
  function set(next: boolean) {
    if (disposed || next === visible) return;
    visible = next;
    current?.setDemand?.(release, visible);
  }
  function observeVisibility(el: Element) {
    if (disposed) return;
    off?.();
    clearTimeout(timer);
    set(true);
    const start = watch = () => {
      off = observe(el, next => {
        clearTimeout(timer);
        if (next) set(true);
        else timer = setTimeout(() => set(false), 100);
      });
    };
    start();
    return () => {
      if (watch !== start) return;
      watch = undefined;
      clearTimeout(timer);
      off?.();
      off = undefined;
      set(true);
    };
  }
  retarget(initial);
  return { observeVisibility, retarget, dispose };
}

/** Use as `h.article({ ref: binding.observeVisibility }, ...)`. */
export function bindViewDemand(mounted: Target) {
  const { observeVisibility, dispose } = createViewDemand(mounted);
  if (getOwner()) onCleanup(dispose);
  return { observeVisibility, dispose };
}
