# SolidJS 2.0 `h` Proxy DOM Sink & DevTools

`@doeixd/uivm/dom` runs directly on **SolidJS 2.0 core** (`createSignal`, `createMemo`, `createProjection`, `createEffect`, `createRoot`, `onCleanup`, `flush`, `markRaw`, `untrack`) with **no JSX compiler and no Virtual DOM**. Real DOM nodes are constructed once and patched in place by split-phase reactive bindings.

---

## 1. The Strictly Typed `h` Proxy API

```ts
import { h, mount, mountSurface, flush, activeKeyedListCount } from "@doeixd/uivm/dom";
```

### Element Tag Builders (HTML + SVG)
Every lowercase property on `h` builds a real HTML element (or SVG element in the `http://www.w3.org/2000/svg` namespace for `svg`, `path`, `circle`, `rect`, `g`, `line`, `polygon`, `polyline`, `ellipse`, `defs`, `symbol`, `use`, `text`, `tspan`, `linearGradient`, `radialGradient`, `stop`, `clipPath`, `mask`, `pattern`, `filter`, `feGaussianBlur`, `marker`, `foreignObject`).

Every tag builder has 4 strictly typed overloads:
```ts
h.br();                              // 0 args: empty element
h.input([h.Type("text")]);           // 1 arg (AttrDescriptor or AttrDescriptor[]): attrs only
h.div(["Hello ", h.strong(["world"])]); // 1 arg (DomChildren): children only
h.div([h.Class("card")], ["Body"]);  // 2 args: (attrs, children)
```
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

### Two-Way Form Sugar
```ts
h.input(h.bindInput(() => draft().title, (title) => client.db.draft.set({ title })));
// Expands to: [h.Value(...), h.OnInput(...)]

h.input(h.bindCheckbox(() => todo().done, (done) => client.db.todos.patch(key, { done })));
// Expands to: [h.Type("checkbox"), h.Checked(...), h.OnChange(...)]
```

---

## 2. Keyed Lists & Column-Granular `matchEntry`

### `h.keyedList` & `h.list`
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
- Updating an existing key calls `existing.setEntry(...)` in place — **0 additional `render` calls** across the updated row and all siblings.
- When structure and key order are unchanged (`sameKeyOrder`), DOM order reconciliation is skipped completely (`O(1)`).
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

## 4. Mounting, Unmounting & Diagnostics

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

## 5. DevTools Overlay (`@doeixd/uivm/devtools`)

Zero-dependency floating overlay (framework-agnostic, ~7.4 KB gz), tree-shaken out of production unless imported:

```ts
if (import.meta.env.DEV) {
  const { mountDevtools } = await import("@doeixd/uivm/devtools");
  const dt = mountDevtools(client, {
    target: document.body,       // Element | CSS selector (default: document.body)
    initiallyOpen: false,        // default: false (collapsed draggable launcher)
    maxEvents: 100,              // rolling event waterfall cap (default: 100)
    position: "bottom-right",    // "bottom-right" | "bottom-left"
    theme: "dark",               // "dark" | "light" | "system" (persisted in localStorage)
  });
  // Controls: dt.refresh(), dt.setOpen(true), dt.isOpen(), dt.setTheme("light"), dt.getTheme(), dt.unmount()
}
```
Displays three live tabs powered by `client.inspect()` and `client.subscribeEvents()` (Tailwind Zinc light/dark theme toggle, draggable launcher & header with viewport clamping + position persistence, Escape to close, width toggle `⤢`, Copy JSON, lazy row sampling, and O(1) incremental event prepending):
1. **Views** (`cuts`) — searchable list of active server/split/local views (placement badge, `root`, active params, row & nested counts) and client-derived views/values (`0 server cuts`, inline value preview); click any card to inspect query split stats and live sample rows JSON.
2. **State** (`state`) — live online/offline sync banner (watermark, pending, queued, preloaded), pending optimistic writes, and all local tables/singletons with trait badges (`singleton`, `persist`, `broadcast`), inline singleton key-value chips, and click-to-expand JSON preview.
3. **Activity** (`events`) — filterable (`All` / `Writes` / `Views` / `Errors`) and clearable waterfall of `cut:*`, `mutation:*`, `action:*`, and `session:reset` events; click any row to inspect the full event payload JSON.

---

## 6. SolidJS 2.0 Guardrails, Pitfalls & Workarounds

1. **Never use `createSignal`, `useValue`, `useStream`, or `untrack` in UIVM apps:** Every UIVM reactive primitive (`localSingleton`, `client.status`, `mounted.*`, `router.*`, `client.presence`, `createUndoHistory`, `h.list(() => todo().comments, ...)`, `h.show`) auto-tracks and auto-untracks natively inside `h.*` and `effect()`. Put browser UI state in `localSingleton` / `localTable` instead of raw Solid signals.
2. **Vite & headless Node `"browser"` export condition:** `solid-js` 2.0 ships a non-reactive SSR build under the default Node export condition and the reactive runtime under `"browser"`. Use `uivmVitePlugin()` from `@doeixd/uivm/vite` in Vite apps (auto-injects `"browser"` conditions + `resolve.dedupe`), and run standalone Node + Happy-DOM scripts with `node --conditions=browser script.mjs`.
3. **Microtask effect batching (`flush()`):** SolidJS 2.0 defers split-phase `createEffect` execution to microtasks. `@doeixd/uivm/dom` automatically calls `flush()` after `mount()`, `keyedList` deltas, `matchOne` updates, and DevTools clicks. If you read the DOM synchronously after a reactive update in tests, call `flush()` from `@doeixd/uivm/dom` first.
4. **Never read `entry()` or `todo().field` eagerly in `render`:** `keyedList`'s `render(entry, key)` executes once per key. Any field read outside a thunk (`() => ...`) or `h.matchEntry` captures only the initial snapshot and will never reactively update.
5. **Always pair `handle.unmount()` with `mounted.dispose()`:** `handle.unmount()` tears down Solid owners, DOM nodes, and child `LiveStream` subscriptions; `mounted.dispose()` unsubscribes the server cut and cleans up TanStack DB mirrors. (`mountSurface` and `routerOutlet` do both in one `unmount()` / `dispose()`.)
