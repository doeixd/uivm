# Solid 2 rendering and DevTools

Use the [JSX adapter](#solid-jsx) with an existing Solid toolchain. For HTML-shaped TypeScript, use the `h` renderer below. Both consume live views. The custom compiler, router and DevTools are optional.

`@doeixd/uivm/dom` runs directly on **SolidJS 2.0 core** (`createSignal`, `createMemo`, `createProjection`, `createEffect`, `createRoot`, `onCleanup`, `flush`, `markRaw`, `untrack`) with **no JSX compiler and no Virtual DOM**. Real DOM nodes are constructed once and patched in place by split-phase reactive bindings.

---

## 1. The Strictly Typed `h` Proxy API

```ts
import { h, mount, mountSurface, flush, activeKeyedListCount } from "@doeixd/uivm/dom";
```

### Element Tag Builders (HTML + SVG)
Every lowercase property on `h` builds a real HTML element (or SVG element in the `http://www.w3.org/2000/svg` namespace for `svg`, `path`, `circle`, `rect`, `g`, `line`, `polygon`, `polyline`, `ellipse`, `defs`, `symbol`, `use`, `text`, `tspan`, `linearGradient`, `radialGradient`, `stop`, `clipPath`, `mask`, `pattern`, `filter`, `feGaussianBlur`, `marker`, `foreignObject`).

Every tag builder supports **both** ordinary HTML props-object + variadic children AND the existing descriptor-array API (100% backwards-compatible, zero JSX transform):
```ts
// Ordinary HTML props-object + variadic children (recommended for new code):
h.hr();
h.h1("Issues");
h.h2(() => issue().title); // direct reactive primitive child (updates Text node in place)
h.button(
  { type: "button", class: "btn", disabled: saving, onClick: () => save() },
  () => (saving() ? "Saving…" : "Save"),
);
h.input({ type: "search", placeholder: "Filter…", bind: req.state.filters.field("search") });
h.input({ type: "checkbox", checked: () => issue().done, onChange: (done) => toggle(done) });
h.a({ class: "link", attrs: routerLink(router, "issueDetail", () => ({ projectId, issueId })) }, () => issue().title);

// Existing descriptor-array forms (still 100% supported):
h.input([h.Type("text")]);
h.div([h.Class("card")], ["Body"]);
```
- **Props rules:** Plain objects in first position are typed per tag (no `Partial<HTMLElement>` or blanket index signature — typos like `{ disabeld: true }` and children on void elements like `h.input({ type: "text" }, "x")` are compile-time errors!). `attrs` composes descriptor bundles (`routerLink`, `draft.field`, `draft.formAttrs`), `bind` lowers to `bindInput`/`bindCheckbox`/`bindSelect`, neither is ever emitted as an HTML attribute, `type` is established before `value`/`checked`, and single-owner conflicts (`bind` + `value`, duplicate `href`/`onClick`) fail fast with clear diagnostics.
- **`h.for` / `h.list` props support:** `attrs` and `itemAttrs` accept either descriptor arrays OR plain props objects (`attrs: { class: "issue-list" }`, `itemAttrs: (id) => ({ "data-issue-row": id, class: () => ... })`).
- **Higher-order components, passive tracing & Template Engine v2 (`@doeixd/uivm/dom`):**
  - `Component.make(name?, body)` / `defineComponent<P>(name?, body)` returns a plain callable DOM function `Comp(props)` AND `Comp.with(builder, props)` for lexical builder injection (`withDevtools(h, recorder)`, SSR, or test builders — zero mutable global renderer state, never double-invokes accessors). Effect-style class tags are also supported via `Component.Class<P>(name)` / `Component.make<P>(name)` (`class Card extends Component.Class<Props>("Card") { render(h, p) { ... } }`) and `Component.is(v)`.
  - `withDevtools(h, recorder, options?)` decorates any `h` builder with passive single-pass DOM attribution (`WeakMap<Node, DomBindingAttribution>`, zero strong DOM node refs, zero captured values). Pair with `createDevtoolsRecorder({ maxEvents? })`, `getNodeAttribution(node)` (walks ancestors), `getDirectNodeAttribution(node)`, and `trackFieldReads(accessor, onFieldRead?)` to record exact field paths (`issue().title`, `issue().comments.keys()`) in one compute pass.
  - **Template Engine v2** (`Template.make<P>(name?, (t, slot) => ...)` / `h.template` / `createTemplate`, `Template.is`, `Template.invalidate`): compiles static markup once into a hoisted `<template>.innerHTML` DOM skeleton cached per `(definition, document, generation)`, walks cloned roots in a single flat linear pass (`_$walk` with `WALK_FIRST`/`WALK_NEXT`/`WALK_PARENT`/`WALK_CAPTURE`), delegates common bubbling events (`_$delegateEvent`), supports reactive text/attr/class/style/prop/ref slots plus **structural comment-anchor slots** (`slot.child`, `slot.show`, `slot.for`), renders via a zero-DOM **SSR string fast-path** (`_$ssr`), and adopts SSR nodes in-place during `hydrate()` (`_$hydrateAdopt` / `HydrationCursor`). Cache control via `getTemplateGeneration()` / `invalidateTemplateCache()` (`Template.invalidate()`).
- **Headless form & filter renderers + `createAsyncView`:** `h.formFor(form, { submitLabel, controls })`, `h.field(form.fields.title)`, `h.submit(form, "Save")`, `h.filterBar(filters)`, `h.search(filters.search)`, `h.selectField(filters.status)`, `h.resetFilters(filters)`, `defineControls(...)` (all structural, SSR-safe, zero planner/TanStack runtime dep in `@doeixd/uivm/dom`); and `createAsyncView(mountedView, { mode?, suspend? })` for opt-in Solid 2.0 `<Loading>` / `<Errored>` integration sharing 1 subscription without suspending on optimistic `waiting: true` writes.
Falsy items (`false`, `null`, `undefined`) inside attrs arrays or children arrays are ignored cleanly (making conditional attrs/children trivial).

### Attribute, Property, Event & Ref Helpers (PascalCase on `h`)
| Helper | Behavior |
|---|---|
| `h.Class(val)` / `h.Class(a, b, ...)` | Accepts static or reactive `() => ClassValue`: strings, arrays, or `{ active: boolean }` maps; deduplicates tokens. |
| `h.Style(objOrFn)` | Static or reactive `() => StyleObject` (supports camelCase CSS props AND `--custom-prop` CSS variables); removes keys dropped on update. |
| `h.Value`, `h.Checked`, `h.Selected`, `h.Indeterminate`, `h.Disabled`, `h.Readonly` | Set as **DOM properties** (guarded with `target[name] !== next` so typing in an input preserves cursor selection). |
| `h.Type`, `h.Id`, `h.Name`, `h.Title`, `h.Placeholder`, `h.Href`, `h.Src`, `h.Alt`, `h.Role`, `h.Rel`, `h.Target`, `h.HtmlFor`/`h.For`, `h.Tabindex`, `h.Required`, `h.Hidden`, `h.Multiple`, `h.Autofocus`, `h.Min`, `h.Max`, `h.Step`, … | Set as HTML attributes (`false` removes boolean attrs; `true` sets `""`; `aria-*`/`data-*` map booleans to `"true"`/`"false"`). |
| `h.Attr(name, value)` | Arbitrary attribute name (static or reactive). |
| `h.Aria*` / `h.Data*` | Dynamic prefixed helpers: `h.AriaExpanded(() => open())` → `aria-expanded`; `h.DataTodoId(key)` → `data-todo-id` (camelCase → kebab-case). |
| `h.OnClick`, `h.OnDoubleClick`, `h.OnKeyDown`, `h.OnSubmit`, `h.OnFocus`, `h.OnBlur`, `h.OnPointerDown`, … | Event listeners — **never** treated as reactive accessors; auto-removed via `onCleanup` when owner disposes. Receives `(event)`. |
| `h.OnInput(fn)` / `h.OnChange(fn)` | Unpacks the control value as the **1st argument** and the `Event` as the **2nd**: `(value: string \| boolean, event: Event) => void`. Checkboxes/radios pass `Boolean(target.checked)`; text/select inputs pass `target.value`. |
| `h.Ref(cb)` / `h.ref(cb)` | Imperative element ref `(el) => void \| (() => void)`. Any returned cleanup function is automatically registered with `onCleanup`. |
| `h.Key(k)` | Branded descriptor (ignored on DOM so no stray `key` attribute leaks). |

### Two-Way Form Sugar & `WritableField<T>`
Every `SingletonHandle` exposes `.field(key)` returning a typed `WritableField<T>` (`{ get(), set(next) }`) that binds directly into `h.bindInput`, `h.bindCheckbox`, and `h.bindSelect` (while existing `(getter, setter)` overloads continue working identically):
```ts
// Direct WritableField<T> binding (type-checked against field type!):
h.input(h.bindInput(req.state.filters.field("search"), { debounceMs: 150 }));
h.input(h.bindCheckbox(req.state.prefs.field("compact")));
h.select(h.bindSelect(req.state.filters.field("status")), statusOptions);

// Or explicit (getter, setter):
h.input(h.bindInput(() => draft().title, (title) => client.db.draft.set({ title })));
h.input(h.bindCheckbox(() => todo().done, (done) => client.db.todos.patch(key, { done })));
```

---

## 2. SolidJS 2.0 Control Flow (`h.for`, `h.repeat`, `h.show`, `h.switch`, `h.matchTag`) & `row()` Lens

All Solid 2.0 control-flow helpers are registered directly on the `h` proxy target (never interpreted as HTML tags) and support both fine-grained DOM reconciliation and Node SSR (`@doeixd/uivm/ssr`):

- **`h.for`** — single public iteration helper supporting **4 modes**:
  1. **Value-keyed array** (default): `h.for(() => items(), (item, index) => h.li([h.text(() => `${index()}:${item.title}`)]))` — preserves DOM nodes & input focus on reorder.
  2. **Custom-keyed array**: `h.for(() => rows(), { keyed: (r) => r.id, fallback: () => h.li(["Empty"]), render: (row, index) => h.li([h.text(() => row().title)]) })` — preserves DOM node & unsaved `<input>` state when an object with the same key is replaced.
  3. **Positional array**: `h.for(() => cells(), { keyed: false, render: (cell, index) => h.td([h.text(() => cell())]) })` — preserves node by slot index `index`.
  4. **Live UIVM view / `LiveStream` / native TanStack DB `Collection`**: lowers directly to `keyedList` + `matchEntry`, using `orderVersion` when available to detect stable ordering:
     ```ts
     h.for(req.views.issues, {
       tag: "ul",
       itemTag: "li",
       attrs: [h.Class("issue-list")],
       itemAttrs: (id) => [h.Attr("data-issue-row", id)],
       loading: () => h.li(["Loading…"]),
       empty: () => h.li(["No issues"]),
       onInitial: () => h.span(["Loading row…"]),
       onFailure: (cause, res) => h.span([h.matchError(cause, { _: (e) => String(e) })]),
       render: (issue, id, res) => [h.span([h.text(() => issue().title)])],
     });
     ```
- **`h.repeat`** — `h.repeat(countOrAccessor, (i) => DomChild)` or `h.repeat({ count, from?, render, fallback? })` for counted ranges (skeletons, pagination, stars); preserves existing nodes when growing/shrinking.
- **`h.show`** — admits numeric `0` as truthy (only `null`, `undefined`, `false`, `""` are falsy):
  - Retained (default): `h.show(() => draft.error("title"), (msg) => h.div([h.text(msg)]), fallback)` — updates `msg()` in place without remounting DOM.
  - Keyed remount: `h.show({ when: () => selectedId(), keyed: true, render: (id) => Editor(id), fallback })` — remounts branch cleanly with `onCleanup` only when `id` changes.
- **`h.switch` & `h.match`**:
  - Exhaustive finite-union discriminant table: `h.switch(() => issue().status, { backlog: () => ..., in_progress: () => ..., done: () => ... }, fallback?)`.
  - Short-circuiting ordered match branches: `h.switch([h.match(whenA, (a) => ...), h.match(whenB, (b) => ...)], fallback?)` — inactive branches do no work and losing branches clean up once.
- **`h.matchTag`** — exhaustive matcher over Effect-style `_tag` discriminated unions that retains the active branch across same-tag payload updates (`Edit A -> Edit B`) and narrows the accessor type:
  ```ts
  h.matchTag(mode, {
    Edit: (m) => h.input([h.Value(() => m().draft)]),
    Confirm: (m) => h.span([h.text(() => `Delete ${m().count} items?`)]),
  });
  ```
- **Reactive `row(source, keyOrAccessor)` lens** — works on **both** native TanStack DB `Collection`s AND UIVM `MountedView`/`LiveStream`:
  - `lens()` / `lens.value()`, `lens.entry()` (full `AsyncResult` with `waiting` & `Failure` rollback state), `lens.exists()`, `lens.loading()`, `lens.dispose()`.
  - Handles numeric key `0` cleanly, detaches cleanly when a reactive key accessor returns `undefined` (preventing keyboard shortcuts from silently retargeting when a selected row disappears under a filter), and auto-cleans up on owner disposal.

### `h.keyedList` & `h.list` (Low-Level Entry Access)
`h.list(source, options)` is a shorthand for `h.keyedList` that accepts either a `MountedView` (automatically reading `source.rows`) or a raw `LiveStream`:

```ts
h.list(mounted, {
  tag: "ul",                       // defaults to "div"
  attrs: [h.Class("todo-list")],
  empty: () => h.li(["Empty!"]),   // mounted when 0 keys; auto-disposed when rows arrive
  render: (entry, key) =>          // CALLED ONCE per key when it enters the stream!
    h.li([h.DataKey(key)], [
      h.matchEntry(entry, {
        onInitial: () => h.span(["Loading…"]),
        onFailure: (cause, res) => h.span([h.matchError(cause, { _: (e) => String(e) })]),
        onSuccess: (todo, res) => [
          h.span([h.text(() => todo().title)]),
          h.small([h.text(() => (res().waiting ? "saving…" : "saved"))]),
        ],
      }),
    ]),
});
```

**Performance & memory mechanics:**
- Each mounted key gets its own child `createRoot` and `createSignal<Entry<A, E>>(initial, { equals: false })`.
- A value-only update can replace the entry in place. Read reactive values inside the row so the renderer can reuse its DOM.
- When structure and key order are unchanged, the renderer can skip DOM moves. Comparing key arrays can still take work proportional to the list length.
- Removing a key disposes its Solid root (cascading cleanup to all nested `keyedList`s, effects, refs, and event listeners) and removes its DOM nodes.

### Column-Granular `createProjection` in `h.matchEntry`
When an `Entry` transitions to `Success` and its `value` is a plain object record:
- `h.matchEntry` backs `value` (`todo`) with a SolidJS 2.0 `createProjection` store.
- Only fields whose value actually changed (`!Object.is(draft[k], sanitized)`) notify subscribers! Updating `todo.done` re-runs `() => todo().done` with **0 executions** of `() => todo().title`.
- Nested `LiveStream` properties (from `include()`) are wrapped with `markRaw()` so the projection leaves stream internals untouched.

### Nested `h.list` (Auto-Untracked Thunks)
Inside `onSuccess(todo, res)`, mount nested `include()` streams by passing a thunk directly to `h.list` (or `h.keyedList`):
```ts
h.list(() => todo().comments, {
  tag: "ul",
  render: (comment) => h.li([h.matchEntry(comment, { onSuccess: (c) => h.text(() => c().body) })]),
});
```
Why? `todo().comments` is a stable `CollectionLiveStream` instance for the lifetime of the parent key. `h.list` / `h.keyedList` automatically evaluates the thunk inside `untrack(...)` during setup so the nested list stays mounted across parent field updates and auto-disposes when the parent row leaves — with zero manual `untrack` boilerplate.

---

## 3. Auto-Tracked UIVM State, `createDraft`, Single-Row, Errors & Portals

All UIVM handles are **auto-tracked natively** inside `@doeixd/uivm/dom` reactive closures (`h.text`, `h.Class`, `h.when`, `h.Value`, etc.) with zero `createSignal`, zero `useValue`, zero `useStream`, and zero `untrack`:

- **Callable `SingletonHandle` & `LiveValue`:** `req.state.filters().status`, `client.db.ui().chord`, `client.status().online`, `client.status().pendingMutations`, `mounted.count()`, `mounted.loading()`, `mounted.hasMore()`, `room.peers()` / `room.count()` / `room.others()`, `undo.canUndo()` / `undo.canRedo()`, `router.params().projectId`, `router.query()`, and `router.isActive(...)` are auto-tracked natively inside DOM closures and plain synchronous reads outside.
- **Auto-tracked `effect(fn)`:** runs a reactive side effect over any UIVM values/streams or Solid signals, runs returned cleanups before re-run or owner teardown, and skips during Node SSR.
- **Node-preserving conditional rendering (`h.show`):**
  ```ts
  h.show(
    () => draft.error("title"),
    (msg) => h.div([h.Class("field-error"), h.Role("alert")], [h.text(msg)]),
    () => h.span([h.Class("field-hint")], ["Required"]), // optional fallback
  );
  ```
  Treats `null`, `undefined`, `false`, and `""` as falsy and passes a reactive `Accessor<NonNullable<T>>` (`msg`) into `render`. **Preserves the mounted DOM node** across consecutive truthy updates (changing `"Too short"` → `"Already taken"` updates `msg()` in place without tearing down/remounting `<div role="alert">`), and works identically in both browser DOM and Node SSR (`@doeixd/uivm/ssr`).
- **Direct TanStack DB `Collection` rendering & reactive `row()` lens:** Pass any resolved TanStack DB `Collection` directly to `h.list(collection, { loading, empty, render })` or `h.matchOne(collection, ...)` (zero `@tanstack/db` runtime dependency in `@doeixd/uivm/dom`, zero second store copy, ref-counted single `subscribeChanges` listener, `O(1)` in-place updates on 10k+ rows, reversible numeric/string keys; throws clearly if given an unresolved `CollectionOptions` descriptor). Use `row(collection, keyOrAccessor)` for a reactive single-row lens (`pin()`, `pin.entry()`, `pin.exists()`, `pin.loading()`, `pin.dispose()`) that detaches the previous key's listener on key change and auto-cleans up on owner disposal.
- **Direct `LiveStream`, `localTable`, cold-load skeletons & infinite scroll:** `h.list(() => issue().comments, ...)` auto-untracks nested `include()` streams; `h.list(client.db.toasts, ...)` renders a `localTable` directly with 0 views; `h.list(mounted, { loading, empty, render })` renders a skeleton while `mounted.loading()` is true instead of flashing `empty`; `h.intersect(onVisible, opts)` attaches an auto-cleaned `IntersectionObserver` for `mounted.hasMore()` + `loadMore()`; `mounted.values()`, `mounted.value(key)`, and `mounted.first()` return unwrapped `Success` rows reactively.
- **Fault isolation (`h.catchError`):** backed by SolidJS 2.0 `Errored` (plus sync `try/catch` in Node SSR); catches both sync and reactive throws in `children()` without halting the reactive graph and renders `fallback({ error, reset })`.
- **Accessible modal dialogs (`h.dialog`):** built on `h.portal` with `role="dialog"`, `aria-modal="true"`, LIFO `Escape` stack across nested dialogs, backdrop click dismissal, `Tab`/`Shift+Tab` focus trap, `initialFocus`, and focus restoration on close.
- **Isomorphic document `<head>` (`useHead` & `renderToHtmlWithHead`):** `useHead(() => ({ title, titleTemplate, meta, links }))` reconciles `document.title` and `data-uivm-head` tags in the browser (restoring previous values on cleanup) and feeds `renderToHtmlWithHead` / `renderToHtmlStream({ onHead })` in `@doeixd/uivm/ssr` with strict XSS escaping and `javascript:`/`data:` URL rejection.
- **Derived collections & scalar values:** `defineDerivedView` (client-side `filter`/`map` with 0 extra server cuts) and `defineDerivedValue` (memoized scalar `LiveValue<Out>` mountable via `client.mount(dv)` or `defineSurface({ values: { ... } })`).
- **`createDraft(singletonHandle, options?)` & validated `createTxState` (`txState.field`):** `draft.field("title")`, `draft.select("priority")`, `draft.formAttrs("/api/uivm/form/issue", onSubmit)` (progressive no-JS POST + client submit interception), `draft.error("title")`, `draft.isDirty()`, `draft.dirtyFields()`, `draft.setInitial(next)`, `draft.insert(req.writes.projects, candidate, { reset })`, `draft.submit(...)`; `txState.patch(req.writes.issues, cur, { title })`, `txState.insert(...)`, `txState.conflict()`, and `txState.resolveConflict("takeTheirs" | { target, key, merge })`.
  - **Inline row-field editing (`txState.field`):** Bind an `<input>`, `<textarea>`, or `<select>` directly to a live row column with automatic validation, no-op skip (`Object.is`), optional trimming/parsing/debouncing, `Name`, reactive `Value`, and `aria-invalid`:
    ```ts
    const tx = createTxState();

    // Commits on blur/Enter (`on: "change"`, default), trims whitespace, sets `aria-invalid` on field error:
    h.input(tx.field(req.writes.issues, () => issue(), "title", { trim: true, label: "rename" }));

    // Live debounced editing (`debounceMs > 0` automatically switches `on` to `"input"` + auto `onCleanup`):
    h.textarea(tx.field(req.writes.issues, () => issue(), "description", { debounceMs: 300 }));

    // Numeric / typed parser + opt-out of `aria-invalid`:
    h.input([
      h.Type("number"),
      ...tx.field(req.writes.issues, () => issue(), "points", {
        parse: (raw) => Number(raw),
        on: "change",
        ariaInvalid: false,
      }),
    ]);
    ```
    Signature: `txState.field(handle, rowAccessor, fieldName, { trim?, parse?, on?, debounceMs?, label?, ariaInvalid? })` (`TxFieldOptions`).
- **Keyboard shortcuts & 2-key chords (`bindHotkeys`):** SSR-safe keyboard binding utility that auto-disposes via `onCleanup` when called inside a Solid owner (or manually via the returned `() => void` disposer):
  ```ts
  import { bindHotkeys } from "@doeixd/uivm/dom";

  const unbind = bindHotkeys(
    {
      "Mod+K": () => openCommandPalette(),              // Cmd+K on macOS, Ctrl+K elsewhere
      "Esc": { handler: () => closeModal(), allowInInputs: true },
      "g o": () => router.navigate("overview"),         // 2-key Vim-style chord
      "g i": () => router.navigate("issues", { projectId: router.params().projectId }),
      "j": { handler: () => selectNext(), allowRepeat: true, repeatIntervalMs: 80 },
    },
    {
      // target: window,         // default: window (SSR-safe no-op when window is absent & no target)
      // allowInInputs: false,   // default: ignores INPUT / TEXTAREA / SELECT / contenteditable
      // preventDefault: true,   // default: true
      // allowRepeat: false,     // default: `repeatIntervalMs > 0` (false when 0)
      // repeatIntervalMs: 0,    // throttle held-key repeats in ms
      // chordTimeoutMs: 850,    // ms before pending 1st chord key resets (default: 850)
      onChordChange: (prefix) => client.db.ui.set({ chord: prefix }), // receives e.g. `"g"`, then `null`
      enabled: () => !modalOpen(), // dynamic gate; clears pending chord when false
    },
  );
  ```
  Each binding accepts either a handler `(event: KeyboardEvent) => void` or a `HotkeyBinding` object `{ handler, allowInInputs?, preventDefault?, allowRepeat?, repeatIntervalMs? }` overriding global `BindHotkeysOptions`. Supports `Mod`, `Ctrl`/`Control`, `Meta`/`Cmd`/`Command`, `Alt`/`Option`, `Shift`, `Esc`, `Space`, shifted symbols (`?`, `/`, `+`, `Mod++`), and 2-key space-separated chords.
- **Input bindings:** `h.bindInput(value, onInput, { debounceMs?, flushOnBlur? })`, `h.bindCheckbox`, and `h.bindSelect`.
- **DevTools (`@doeixd/uivm/devtools`):** surfaces server cuts alongside client-derived views/values (`0 server cuts`), live `client.status()` online/offline/queue metrics, local table trait tags (`singleton`, `persist`, `broadcast`), and `action:send` / `action:ack` / `session:reset` / conflict events.
- **`h.bindSelect(value, onChange)`:** pairs with `h.bindInput` and `h.bindCheckbox`.
- **`useValue(source)` & `useStream(source)`:** optional explicit bridge helpers (still exported for custom subscribables), alongside `untrack` and owner-safe `onCleanup`.
- **`h.matchOne(mountedOrStream, { onEmpty?, onInitial?, onFailure?, onSuccess })`** — renders the first row of a `MountedView` or `LiveStream` reactively without a list wrapper (ideal for detail pages and aggregate summaries).
- **`h.matchError(causeOrAccessor, handlers)`** — exhaustive matcher over `@doeixd/uivm/core` tagged errors (`IvmAuthError`, `IvmValidationError`, `IvmNotFoundError`, `IvmConflictError`, `IvmOfflineError`, `IvmHydrationError`, plus fallback `_`). Accepts either a raw `Cause` or `Accessor<Cause>` (when given an accessor, returns a reactive child thunk).
- **`h.when(conditionAccessor, (valAccessor) => DomChild, fallback?)`** — boolean truthiness branch switcher (memoizes boolean truthiness; prefer **`h.show`** when you want a reactive typed `Accessor<NonNullable<T>>` whose DOM node is preserved across truthy value updates and SSR).
- **`h.text(valueOrAccessor)`** — creates a `Text` node; when passed a function, updates `node.data` reactively in place without creating wrapper elements.
- **`h.portal(targetElOrSelector, () => DomChild)`** — mounts children into `target` (e.g. `document.body` or `"#modal-root"`) under the current Solid owner and removes/disposes them automatically on owner cleanup.

---

## Solid JSX

### Choose how to supply the client

On **npm v0.6.0**, pass a concrete client in `useView(view, { client })` or in `UivmProvider`. To share a typed hook without a provider, wrap the standalone hook in your app’s client module. Upgrade to v0.7.0 to follow the [quick start](https://github.com/doeixd/uivm#quick-start) directly.

In **v0.7.0**, use `createSolidHooks` to bind once in the module that creates the client. Create server-rendered clients per request. The factory borrows its client and opens no subscriptions until a view or surface is used.

```ts
// tasks.ts, after constructing client
import { createSolidHooks } from "@doeixd/uivm/solid";
export const { useView, useSurface, useClient } = createSolidHooks(client);
```

```tsx
// A component in a different module
import { For } from "solid-js";
import { projectTodos, useView } from "./tasks";

export function Tasks(props: { projectId: string }) {
  const list = useView(projectTodos, { params: { projectId: () => props.projectId } });
  return <For each={list.allKeys()}>{id => {
    const row = list.row(id);
    return <p>{row.value()?.title} {row.error() ? "Change rejected" : ""}</p>;
  }}</For>;
}
```

Use a typed view definition to infer the selected columns and check declared parameters. A string name alone gives the bound hook no row schema. The bound hooks supply their own client. Use a standalone hook for a different client.

### When the active client changes (v0.7.0)

Pass the accessor itself, as in `createSolidHooks(currentClient)`. Calling `currentClient()` before binding captures a snapshot.

| Call | Fixed client | Client accessor |
| --- | --- | --- |
| `hooks.useView(view)` | Returns a view handle. | Keeps the handle, releases its old mount reference, and drops previous rows even with `keepPreviousData`. |
| `hooks.useClient()` | Returns the concrete client. | Read in an event handler or tracked computation to get the current client. |
| `const board = hooks.useSurface(surface)` | Read `board.views` and `board.actions`. | Read `board().views` and `board().actions` inside a reactive scope. Avoid retaining old actions across switches. |

Standalone `useView(view, { client: currentClient })` also supports an accessor in v0.7.0. Standalone `useSurface` still takes a concrete client. Client switching does not dispose application-owned clients.

### Provider and standalone hooks

Zero runtime dependency on `@tanstack/db`, `@doeixd/uivm-planner`, `@solidjs/router`, DOM `h` helpers, or Vite — depends only on `solid-js` and `@doeixd/uivm-core` via structural contracts:

```tsx
import { For, Show } from "solid-js";
import {
  UivmProvider,
  useClient,
  useView,
  adaptMountedView,
  useSurface,
  createSolidForm,
} from "@doeixd/uivm/solid";

// 1. Provide client (borrowed by default: `owned: false`; pass `owned: true` to dispose on unmount):
<UivmProvider client={client}>
  <IssuesBoard projectId="p-core" />
</UivmProvider>

// 2. Incremental keyed view hook (shares compatible mounts via ref-counting, parks on onCleanup):
function IssuesBoard(props: { projectId: string }) {
  const client = useClient();
  const issues = useView(projectIssuesView, {
    params: () => ({ projectId: props.projectId }),
    parkMs: 30_000,         // default 30_000 (0 = dispose immediately)
    maxParked: 12,          // default 12
    keepPreviousData: false, // default false (prevents cross-scope row bleed)
  });

  // Value-only changes can keep the ordered keys stable.
  return (
    <Show when={issues.ready()} fallback={<p>{issues.error() ? String(issues.error()) : "Loading…"}</p>}>
      <ul>
        <For each={issues.successKeys()}>
          {(id) => {
            const cell = issues.row(id); // { value, entry, waiting, error }
            return <li>{cell.value()?.title} {cell.waiting() ? "(saving…)" : ""}</li>;
          }}
        </For>
      </ul>
      <button onClick={() => issues.retry()}>Retry</button>
    </Show>
  );
  // Or ergonomic array access: `<For each={issues.rows()}>`, plus `entries()`, `allKeys()`,
  // `one()`, `value()`, `count()`, `refreshing()`, `waiting()`, `mounted`, `stats()`, `dispose()`.
}

// The following examples belong inside a component under the provider.
const client = useClient<typeof appClient>(); // appClient is the concrete provider client
// 3. Wrap an existing MountedView without re-mounting:
const handle = adaptMountedView(mounted, { ownsMounted: false });

// 4. Data-only Surface or RouteContract resolution (NEVER invokes any `h` renderer!):
const { views, values, writes, state, collections, actions, pending, submissions, params, tx } =
  useSurface(IssuesRouteContract, { params: { projectId: "p-core" } });

// 5. JSX-native spread props adapter for Drizzle `ModelFormDef` or `HeadlessForm`:
const form = createSolidForm(quickCreateForm, {
  context: { projectId: () => "p-core" },
  submit: ({ input }) => client.db.issues.insert(input),
});
// <form {...form.props()} method="post"><input {...form.context.projectId.props()} /><input {...form.fields.title.props()} /></form>
```

### Custom Solid 2 Compiler Frontend (`@doeixd/uivm/solid-compiler`)
Build-only, zero Vite/DOM/SQLite runtime dependency. Enable automatically in Vite via `uivmVitePlugin({ solid: "uivm", aotTemplates: true, optimizer: true })` or call directly in build scripts:
- **`compileSolidModule(code, options)`:** compiles `.tsx`/`.jsx` (and AOT `h.*` subtrees in `.ts`) to Template Engine v2 DOM (`generate: "dom"`), SSR string fast-path (`"ssr"`), or hydration (`"hydrate"`) output with SourceMap v3 and warm-cut Vite HMR acceptance.
- **UIVM lowering passes & diagnostics (`UIVM401`–`UIVM403`):** automatically lowers `<For each={list.rows()}>{(item) => ...}</For>` to incremental keyed `<For each={list.successKeys()}>` + `list.row(id)` cells (`findIncrementalKeyedListLowerings`), hoists static `h.*` subtrees into `<template>` clones (`findHoistableHSubtrees`), extracts UI `FieldDemand[]` (`extractFieldDemands`, `extractProjectFieldDemands`), and reports unknown view fields (`UIVM401`), non-keyed loops (`UIVM402`), and eager reads (`UIVM403`).
- **`compileSolidApp(options)`:** closed-loop whole-app pipeline combining `extractProjectFieldDemands` → `analyzeApplication` → `optimizeApplication` → `compileSolidModule` with `buildKnownViewsFromGraph`.

---

## 5. Mounting, Unmounting & Diagnostics

```ts
// Standard mount (pass a factory `() => Node` so everything runs inside the root owner):
const handle = mount("#app", () => buildApp());
handle.stats(); // { lists: number, slots: number }
handle.unmount(); // disposes Solid root, effects, event listeners, refs, portals & keyed lists

// Surface mount (resolves views/writes/state/services AND disposes them on unmount):
const surfaceHandle = mountSurface("#app", PageSurface, client, {
  props: { heading: "Inbox" },
  services: { analytics },
});
surfaceHandle.req;       // ResolvedRequirements
surfaceHandle.unmount(); // disposes BOTH DOM owners and all mounted views!

// Global active keyed list counter (assert `activeKeyedListCount() === 0` in leak tests):
activeKeyedListCount();
```

> Always pass a function `() => h.div(...)` to `mount(...)` rather than an eagerly created `Node`. (`mount` does adopt unowned subtrees via `adoptUnownedSubtree`, but building inside the factory ensures `getOwner()` is active from the start.)

---

## 6. DevTools Overlay & Passive `TraceEvent` v1 Protocol (`@doeixd/uivm/devtools`)

Zero-dependency floating overlay (framework-agnostic), tree-shaken out of production unless imported (or zero-cost stubbed via `virtual:uivm/devtools` in production Vite builds):

```ts
if (import.meta.env.DEV) {
  const { mountDevtools } = await import("@doeixd/uivm/devtools");
  const dt = mountDevtools(client, {
    target: document.body,       // Element | CSS selector (default: document.body)
    initiallyOpen: false,        // default: false (collapsed draggable launcher)
    maxEvents: 100,              // rolling event waterfall cap (default: 100)
    position: "bottom-right",    // "bottom-right" | "bottom-left"
    theme: "dark",               // "dark" | "light" | "system" (persisted in localStorage)
    recorder,                    // optional shared TraceRecorder for Vite DevTools / CLI hosts
    outlet,                      // optional RouterOutletHandle for passive Navigation lane inspection
  });
  // Controls: dt.recorder, dt.refresh(), dt.setOpen(true), dt.isOpen(),
  //           dt.setTheme("light"), dt.getTheme(), dt.inspectNode(el), dt.exportTrace(), dt.unmount()
}
```

### Passive `TraceEvent` v1 Protocol, Redaction, DOM Attribution & Explainer
All protocol primitives are exported from `@doeixd/uivm/devtools` with zero external deps and private-by-default redaction (strips passwords, tokens, cookies, auth headers, secrets, raw SQL, and raw payloads; never invokes accessor getters):

```ts
import {
  createTraceRecorder,
  redactTraceValue,
  isSensitiveTraceKey,
  registerDomAttribution,
  inspectDomNode,
  explainClientState,
  createViteDevtoolsAdapter,
} from "@doeixd/uivm/devtools";

// Bounded count + byte ring buffer (`maxEvents: 500`, `maxBytes: 512_000`) with cursor streaming:
const recorder = createTraceRecorder(client, { maxEvents: 500, maxBytes: 512_000 });
recorder.startProfiling();
const summary = recorder.stopProfiling();
const bundle = recorder.exportRedactedTrace(); // JSON-safe v1 bundle consumable by `uivm profile --trace`

// WeakMap DOM attribution (zero strong Node references — powers the header Element Picker):
registerDomAttribution(el, { component: "IssueRow", view: "projectIssues", table: "issues", key: "i-1" });
const chain = inspectDomNode(clickedEl); // walks ancestors -> { target, nearest, chain, resolved }

// Structured client state explainer (`confidence: "observed" | "inferred" | "unknown"`):
const why = explainClientState(client.inspect(), recorder.getEventsSince(0).events, {
  kind: "row-disappeared", // or "why-not-updated" | "why-refetched"
  table: "issues",
  key: "i-1",
});

// Read-only Vite DevTools Kit / CLI host adapter:
const adapter = createViteDevtoolsAdapter(client, recorder);
// adapter.snapshot(), adapter.subscribeFrom(cursor, cb), adapter.inspectNode(el), adapter.explain(query), adapter.exportRedactedTrace()
```

### Follow a record through the app

1. Click **Inspect**, then pick a rendered element. If the binding has query attribution, **Show query** takes you to its active cut (a specific query subscription) or searches by view name.
2. In **Queries**, search by table, view, parameter value, cut ID or role. In Pulse, try an issue ID such as `solid-5802` to find a detail subscription. To find that issue inside a list, expand the list query and search its sample instead.
3. Select a row to read its fields. **Copy row** copies one record. **JSON** shows the whole sample. The client samples up to 25 rows per active cut. A missing row in that sample says nothing about the rest of the result. **Execution** shows the server and browser work, sync version and cache counts.
4. Click **Show activity** to narrow the recent event log to the cut ID. Expand an event to see its payload. Clear the search to see unrelated writes, acknowledgements and errors. The log is bounded and only includes events observed since the overlay mounted or the last reset.
5. Use **Loading** to check background priorities, grouped warming reasons, active holds, cache usage and navigation timings. Expand a job and choose **Show query** to check its data. Reading this panel never starts or retains queries.
6. Check **State** for offline queues, pending optimistic writes and browser-owned records. Local tables and computed views use the same sample viewer.

Search and copy use redacted previews. Long strings and nested values may be truncated. **Record** and **Copy trace** use the passive `TraceEvent` v1 recorder. Drag the launcher or header to reposition the panel, use the width toggle for long values, and press Escape to close.

### Explain a slow navigation

1. Check **Loading → Recent navigations**. **Ready p95** uses the recorded times for committed navigations in the retained history. Superseded, cancelled and failed attempts do not count. **No initial wait** counts commits where the router reported immediate readiness. This can include screens with no required reads, so it does not measure network cache hits.
2. Expand a navigation to see which views or loaders held it up and which could finish later. **Shell to ready** measures the interval between revealing the destination shell and committing the route. Select **Inspect** next to a dependency to search currently mounted queries for that view. The current data may have changed since the recorded navigation.
3. In **Queries**, expand a query to see **Data coverage**. A partial projection might supply a title while the comment thread is still missing. **Inspect source** opens the supplying subscription when available. **Editable** means the data can back an editor. The server still decides whether a write is authorized.
4. Check the job trigger, effective priority and pause reason. **Warm cache** shows retained views and estimated bytes against scheduler limits. **Recent preload decisions** shows the last six outcomes. Durations include queue time and appear only when the matching queue event remains in the trace.

---

## 7. SolidJS 2.0 Guardrails, Pitfalls & Workarounds

1. **Use UIVM for shared/relational/persisted state, and `solid-js` directly for local ephemeral presentation state:** Every UIVM reactive primitive (`localSingleton`, `client.status`, `mounted.*`, `router.*`, `client.presence`, `createUndoHistory`, `row()`, `h.for`/`h.list(() => todo().comments, ...)`, `h.show`) auto-tracks and auto-untracks natively inside `h.*` and `effect()`. For purely local, non-relational presentation state (hover, disclosure, transient input state), import `createSignal`, `createMemo`, `createEffect`, and `onCleanup` directly from `solid-js`; for opt-in Solid 2 `<Loading>` / `<Errored>` boundaries over mounted views, use `createAsyncView(mountedView)` or `@doeixd/uivm/solid` alongside UIVM's `h.catchError`.
2. **Vite & headless Node `"browser"` export condition:** `solid-js` 2.0 ships a non-reactive SSR build under the default Node export condition and the reactive runtime under `"browser"`. Use `uivmVitePlugin()` from `@doeixd/uivm/vite` in Vite apps (auto-injects `"browser"` conditions + `resolve.dedupe`), and run standalone Node + Happy-DOM scripts with `node --conditions=browser script.mjs`.
3. **Microtask effect batching (`flush()`):** SolidJS 2.0 defers split-phase `createEffect` execution to microtasks. `@doeixd/uivm/dom` automatically calls `flush()` after `mount()`, `keyedList` deltas, `matchOne` updates, and DevTools clicks. If you read the DOM synchronously after a reactive update in tests, call `flush()` from `@doeixd/uivm/dom` first.
4. **Never read `entry()` or `todo().field` eagerly in `render`:** `keyedList`'s `render(entry, key)` executes once per key. Any field read outside a thunk (`() => ...`) or `h.matchEntry` captures only the initial snapshot and will never reactively update.
5. **Always pair `handle.unmount()` with `mounted.dispose()`:** `handle.unmount()` tears down Solid owners, DOM nodes, and child `LiveStream` subscriptions; `mounted.dispose()` unsubscribes the server cut and cleans up TanStack DB mirrors. (`mountSurface` and `routerOutlet` do both in one `unmount()` / `dispose()`.)
