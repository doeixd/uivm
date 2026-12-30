---
name: uivm
description: Build, integrate, test, and debug applications using @doeixd/uivm (UI View Maintenance). Use for UIVM live relational queries across server and browser, Solid 2 JSX or h rendering, routing, optimistic writes, transports, persistence, SSR, and query planning or optimization.
license: MIT
metadata:
  author: doeixd
  repository: https://github.com/doeixd/uivm
---

# UI View Maintenance

Start with the app’s installed package, rendering path, and data ownership. UIVM plans work across server and browser. TanStack DB maintains relational results, Solid 2 tracks UI reads, and Effect represents row state. Keep existing routers, transports, and JSX tooling unless the task calls for replacing them.

## Choose the right reference

Read the relevant section first. The export index is large, so search for the exact symbol or entry point.

| Task | Reference |
| --- | --- |
| Pick imports, check a type or find an optional adapter | [Public exports](references/api-reference.md) |
| Define a schema, join, parameter, local filter, fragment, surface, or transaction | [Queries and writes](references/queries-fragments-surfaces.md) |
| Bind Solid hooks, render keyed rows, use forms, compile JSX, or inspect DOM updates | [Solid, DOM and DevTools](references/dom-and-devtools.md) |
| Plan nested routes, use Solid Router, control transitions or preload views | [Routing and navigation](references/routing-bfcache-url.md) |
| Connect a server, persist writes, handle permissions, configure Vite, optimize plans or test multiple clients | [Transports, storage and testing](references/transports-security-persistence.md) |
| Diagnose a stale result, inspect a cut, decode a frame, or hydrate SSR data | [Architecture and protocol](references/architecture-and-protocol.md) |

## Check the version before writing code

The references follow the repository. Resolve imports against the installed declarations. The bound hook factory and client accessors were introduced in v0.7.0.

- **npm v0.6.0** supports `useView(view, { client })` and `UivmProvider`. Use a local wrapper when a component should import a pre-bound hook.
- **v0.8.0** adds confirmed detail previews, list warming policies, and keyed derived views. See [queries and navigation](references/queries-fragments-surfaces.md).
- **v0.7.0** supports `export const { useView, useSurface, useClient } = createSolidHooks(client)` from an app module. Import the factory from `@doeixd/uivm/solid`. A client accessor changes the return type of the bound `useSurface`. See the Solid guide before switching clients.
- Prefer narrow imports. Put shared schema and views in `@doeixd/uivm/client` consumers. Keep server setup, persistence and secrets out of browser modules. An in-memory demo can deliberately run both sides together.

## Build one live screen

1. Declare ownership with `defineDb`. Use `server` for shared records, `singleton` for a browser filter, and `local` or an existing TanStack DB collection for local rows.
2. Define a named `view` with typed parameters for remote selection. Register the base view on the server and client. Derive local filters and counters from it. Local filters see only loaded rows.
3. Render in the app’s existing style. In JSX read `list.row(id)` inside a keyed list. Use `successKeys()` for successful entries and `allKeys()` to keep errors visible. With `h.for` the renderer receives a value accessor. Use `h.list` and `h.matchEntry` for raw entries.
4. Apply writes through table handles or commands. Check pending, rejection, and previous-value behavior. On the server validate input, authorize writes and scope reads using trusted session data. A UI projection is not a permission boundary.
5. Let owner cleanup release hook mounts. Dispose manually mounted views, DOM handles and owned clients when their owner ends. Keep borrowed clients alive. Bound the count and lifetime of parked views.

## Verify the behavior you changed

- For queries, compare initial rows, a single edit, a membership or ordering change, and a parameter switch. Check stale responses after a switch. Use `createMemoryHarness` from `@doeixd/uivm/testing` for deterministic client/server interactions.
- For optimistic writes, exercise a rejection. For transport changes, test reconnect, replay, and isolation between clients. Persistence alone does not observe external SQL updates.
- For rendering, test under Solid’s browser conditions. In Solid 2, use `flush()` for synchronous assertions after signal writes. Check whether a keyed edit actually changes list order before claiming sibling work was skipped.
- In the UIVM checkout, use `npm run check` for the workspace, `npm run size` for bundle budgets and `npm run docs:check` for documented exports and named imports. Pulse has separate dependencies and tests. In downstream apps use their own build and test commands.
