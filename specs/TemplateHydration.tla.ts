/**
 * TLA-ts formal model of `@doeixd/uivm/dom` template SSR -> hydration cursor adoption ->
 * live reactive mutations & delegated event cleanup -> mismatch recovery fallback
 * (`packages/dom/src/template-runtime.ts`, `components-and-templates.ts`, `index.ts`).
 *
 * Models:
 * - SSR string output generating a container DOM node (`ssrNodeId = 1`) with root tag
 *   (`"div"` | `"span"`) and child count (`1` | `2`) against a compiled blueprint expecting
 *   `<div />` with 2 structural slots (1 dynamic text slot + 1 delegated event + 1 direct listener).
 * - Browser hydration cursor adoption (`withHydrationCursor` + `adoptTemplateRoot` + `hydrateWalkElement`):
 *   - Matching SSR markup adopts `ssrNodeId` in-place (`hydratedNodeId === ssrNodeId`, 0 replacements).
 *   - Structural mismatch marks `cursorMismatched = true` and falls back to `cloneClientSkeleton`
 *     (`hydratedNodeId = 2`) BEFORE binding any effects or listeners -> 0 orphaned listeners!
 * - Live reactive mutations (text updates, reactive `_$spread` event handler swaps, delegated dispatch).
 * - Root disposal / unmount (`disposeRoot` + `cleanupDetachedDelegationRoot`), cleaning up every
 *   delegated handler slot and direct listener.
 *
 * Safety Invariants:
 * 1. `InPlaceAdoptionOnMatch`: When SSR markup matches template blueprint, `hydratedNode === ssrNode`
 *    (0 unnecessary node replacements) and every dynamic slot is bound exactly once.
 * 2. `SafeMismatchRecovery`: On structural mismatch, hydration cleanly falls back to a fresh client
 *    clone with all slots bound and 0 orphaned listeners.
 * 3. `ZeroListenerLeakOnUnmount`: After root disposal/unmount, all delegated handler slots and
 *    direct listeners for unmounted nodes are cleaned up (`activeHandlers === 0`).
 */

type Phase = "idle" | "ssr_ready" | "hydrating" | "walked" | "mounted" | "unmounted";
type Tag = "div" | "span";
type ChildCount = 1 | 2;
type NodeId = 0 | 1 | 2; // 0 = none, 1 = SSR node, 2 = fresh client clone

let phase: Phase = "idle";

// SSR output shape (blueprint expects tag === "div" && childCount === 2)
let ssrTag: Tag = "div";
let ssrChildren: ChildCount = 2;
let ssrNodeId: NodeId = 0;

// Hydration cursor & DOM adoption state
let hydratedNodeId: NodeId = 0;
let cursorMismatched = false;
let replacedNodes = 0;

// Dynamic slot binding & listener tracking
let textSlotBinds = 0;
let delegatedSlotBinds = 0;
let directSlotBinds = 0;

let activeDelegatedHandlers = 0;
let activeDirectListeners = 0;
let orphanedHandlers = 0;
let detachedRootDelegateAttached = false;

// Live reactive state while mounted
let textVersion: 1 | 2 = 1;
let eventHandlerVersion: 1 | 2 = 1;
let lastDispatchHandled = false;

const ssrMatchesBlueprint = (): boolean => ssrTag === "div" && ssrChildren === 2;

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

/** Server renders SSR HTML into container (matching or mismatching client blueprint). */
export const renderSsr = (tag: Tag, children: ChildCount) => {
  if (phase !== "idle" && phase !== "unmounted") return;
  phase = "ssr_ready";
  ssrTag = tag;
  ssrChildren = children;
  ssrNodeId = 1;
  hydratedNodeId = 0;
  cursorMismatched = false;
  replacedNodes = 0;
  textSlotBinds = 0;
  delegatedSlotBinds = 0;
  directSlotBinds = 0;
  activeDelegatedHandlers = 0;
  activeDirectListeners = 0;
  orphanedHandlers = 0;
  detachedRootDelegateAttached = false;
  textVersion = 1;
  eventHandlerVersion = 1;
  lastDispatchHandled = false;
};

/** Browser enters `hydrate()` -> `withHydrationCursor(el, ...)` pointing at `ssrNodeId`. */
export const beginHydration = () => {
  if (phase !== "ssr_ready") return;
  phase = "hydrating";
  cursorMismatched = false;
  detachedRootDelegateAttached = true;
};

/**
 * Runs `adoptTemplateRoot()` + `hydrateWalkElement()` BEFORE the `instructions` binding loop:
 * - On match: adopts `ssrNodeId` in-place (0 replacements).
 * - On mismatch: flags `cursorMismatched = true`, clones fresh client skeleton (`nodeId = 2`),
 *   replaces `ssrNodeId` BEFORE any handlers are attached (0 orphaned listeners!).
 */
export const walkAndAdopt = () => {
  if (phase !== "hydrating") return;
  phase = "walked";
  if (ssrMatchesBlueprint()) {
    hydratedNodeId = ssrNodeId;
    cursorMismatched = false;
    replacedNodes = 0;
  } else {
    cursorMismatched = true;
    hydratedNodeId = 2;
    replacedNodes = 1;
    // Any handlers previously on ssrNodeId would have been orphaned; none were bound yet!
  }
};

/** Runs template `instructions` loop: binds text effect, delegated event slot, and direct listener exactly once. */
export const bindDynamicSlots = () => {
  if (phase !== "walked") return;
  phase = "mounted";
  textSlotBinds += 1;
  delegatedSlotBinds += 1;
  directSlotBinds += 1;
  activeDelegatedHandlers += 1;
  activeDirectListeners += 1;
};

/** Reactive text signal mutation while mounted: updates text node in-place without replacing node or rebinding slots. */
export const mutateReactiveText = () => {
  if (phase !== "mounted") return;
  textVersion = textVersion === 1 ? 2 : 1;
};

/** Reactive `_$spread` event handler update: drops old handler via `dropEv()` BEFORE attaching replacement. */
export const swapEventHandler = () => {
  if (phase !== "mounted") return;
  // Drop previous delegated & direct handlers before re-attaching
  activeDelegatedHandlers -= 1;
  activeDirectListeners -= 1;
  eventHandlerVersion = eventHandlerVersion === 1 ? 2 : 1;
  activeDelegatedHandlers += 1;
  activeDirectListeners += 1;
};

/** Dispatches a delegated DOM event on the mounted node. */
export const dispatchDelegatedEvent = () => {
  if (phase !== "mounted") return;
  const nextHandled = activeDelegatedHandlers > 0 && hydratedNodeId !== 0;
  if (nextHandled === lastDispatchHandled) return;
  lastDispatchHandled = nextHandled;
};

/** Unmounts the Solid root (`disposeRoot()` + `cleanupDetachedDelegationRoot(el)`), cleaning all listeners. */
export const unmountRoot = () => {
  if (phase !== "mounted") return;
  phase = "unmounted";
  activeDelegatedHandlers = 0;
  activeDirectListeners = 0;
  detachedRootDelegateAttached = false;
  hydratedNodeId = 0;
  lastDispatchHandled = false;
};

// ---------------------------------------------------------------------------
// Safety Invariants
// ---------------------------------------------------------------------------

/** 1. When SSR markup matches template blueprint, hydratedNode === ssrNode (0 replacements) and every slot is bound once. */
export const InPlaceAdoptionOnMatch = (): boolean => {
  if (phase !== "mounted" || !ssrMatchesBlueprint()) return true;
  return (
    hydratedNodeId === ssrNodeId &&
    !cursorMismatched &&
    replacedNodes === 0 &&
    textSlotBinds === 1 &&
    delegatedSlotBinds === 1 &&
    directSlotBinds === 1
  );
};

/** 2. On structural mismatch, hydration cleanly falls back to a fresh client clone with all slots bound and 0 orphaned listeners. */
export const SafeMismatchRecovery = (): boolean => {
  if (phase !== "mounted" || ssrMatchesBlueprint()) return true;
  return (
    cursorMismatched &&
    hydratedNodeId === 2 &&
    hydratedNodeId !== ssrNodeId &&
    textSlotBinds === 1 &&
    delegatedSlotBinds === 1 &&
    directSlotBinds === 1 &&
    activeDelegatedHandlers === 1 &&
    activeDirectListeners === 1 &&
    orphanedHandlers === 0
  );
};

/** 3. After root disposal/unmount, all delegated handler slots and direct listeners are cleaned up (`activeHandlers === 0`). */
export const ZeroListenerLeakOnUnmount = (): boolean => {
  if (phase !== "unmounted") return true;
  const activeHandlers = activeDelegatedHandlers + activeDirectListeners;
  return (
    activeHandlers === 0 &&
    orphanedHandlers === 0 &&
    !detachedRootDelegateAttached &&
    hydratedNodeId === 0
  );
};
