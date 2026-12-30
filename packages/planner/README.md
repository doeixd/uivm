# `@doeixd/uivm-planner`

Single-graph IVM cut-line planner (`view()`, `defineView`, `defineDb`, `db.relations`/`db.q`/`relCount`), server cut runtime, incrementally updated client mirrors, optimistic transactions, confirmed-only SSR hydration, nested router & unified route contracts (`route()`, `defineContractRouter`), Drizzle structural derivation & SQLite persistence, build-only static compiler/CLI, and pluggable transports over `@tanstack/db` for [`@doeixd/uivm`](https://github.com/doeixd/uivm#readme).

Use [the task list](https://github.com/doeixd/uivm#quick-start) to see how a project parameter changes the server query while a local filter reuses the rows already loaded. For deployment, see [transports and persistence](https://github.com/doeixd/uivm/blob/main/skills/uivm/references/transports-security-persistence.md), including WebSockets, MessagePort, Effect, Cloudflare and D1.

Most users should install `@doeixd/uivm` and import from `@doeixd/uivm/client`, `@doeixd/uivm/server`, `@doeixd/uivm/router`, `@doeixd/uivm/drizzle`, `@doeixd/uivm/compiler`, `@doeixd/uivm/rpc`, or `@doeixd/uivm/testing`.
