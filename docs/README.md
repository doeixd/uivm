# UIVM documentation

Start with the [working task list](../README.md#quick-start). Use [Capabilities](../README.md#capabilities) to choose the next feature. The [Pulse guide](../examples/fullstack-vite-plus/README.md) covers the full application, and the [Solid Router example](../examples/solid-router-starter/README.md) shows how to keep an existing router.

## Guides

The [agent skill](../skills/uivm/SKILL.md) and application developers share these guides.

| Question | Read |
| --- | --- |
| Which module exports this symbol? | [API index](../skills/uivm/references/api-reference.md) |
| How can two users increment a counter safely? | [Atomic integer mutations](atomic-mutations.md) |
| How does visibility control priority? | [Component demand](component-demand.md) |
| Can a detail page reuse fields from several queries? | [Combining projections](projection-composition.md) |
| Why did a navigation wait? | [Read decisions and timing traces](read-tracing.md) |
| How do I limit background work? | [Navigation warming](navigation-warming.md) |
| Which filters belong on the server? | [Queries and surfaces](../skills/uivm/references/queries-fragments-surfaces.md) |
| How do I render, inspect, and dispose a view? | [Solid, DOM and DevTools](../skills/uivm/references/dom-and-devtools.md) |
| When should I preload or park a view? | [Routing and navigation](../skills/uivm/references/routing-bfcache-url.md) |
| What does a subscription send? | [Architecture and protocol](../skills/uivm/references/architecture-and-protocol.md) |
| How do I deploy, persist, and test changes? | [Transports, security and persistence](../skills/uivm/references/transports-security-persistence.md) |

## Design and roadmap

- [Pulse under a two-second delay](pulse-latency-plan.md) sequences the shared read planner, scheduling, optimistic writes and server dependency graph. Start with the [baseline](pulse-latency-plan.md#phase-1-establish-a-reproducible-baseline) and compare results against the [release gates](pulse-latency-plan.md#release-gates).

- [Atomic writes, demand, projection reuse and warming](atomic-and-adaptive-roadmap.md) tracks the first nine changes and current limitations.
- [Live query execution and recovery](live-query-roadmap.md) lays out proposed PRs 10–22, their dependencies and release tests.

## Maintaining the docs

1. Edit the root README and run `npm run docs:sync` to generate the package README with absolute repository links.
2. For API changes, update the relevant guide and export index. List each symbol under its defining entry point or in a shared export list. Mark features that are on main but unavailable in the published package.
3. Run `npm run docs:check` from the repository root. It builds the workspaces, compares the index against the TypeScript exports, checks fenced JS/TS snippets for syntax and named UIVM imports, and checks README synchronization. It does not validate full call signatures or run snippets.
4. Exercise changed examples with the target package version. Run `npm run check` for the workspace tests.

## Design history

The [original blueprint](../PLAN.md), [full-stack design](design-fullstack-dx-and-boilerplate-reduction.md), and [web primitives design](design-production-web-primitives.md) preserve earlier decisions. Use the built declarations and tests for current signatures and behavior.
