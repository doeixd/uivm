# `@doeixd/uivm`

**UI View Maintenance** — unified single-graph Incremental View Maintenance runtime across server, client, and fine-grained SolidJS 2.0 DOM.

## Subpath Exports

- `@doeixd/uivm` — full umbrella export
- `@doeixd/uivm/core` — wire protocol schemas, `AsyncResult` relational lifts, typed errors
- `@doeixd/uivm/client` — browser-only planner & client runtime
- `@doeixd/uivm/server` — server-only planner & cut-line runtime
- `@doeixd/uivm/dom` — strictly typed SolidJS 2.0 `h` proxy API, `h.keyedList`, `h.matchEntry`
- `@doeixd/uivm/testing` — `createMemoryHarness`, `fixture`
- `@doeixd/uivm/drizzle` — `tableFromDrizzle`, `drizzleWhereAst`, `drizzleOrderBy`, `drizzleLoadSubset`

See the [root README](../../README.md) for full documentation and examples.
