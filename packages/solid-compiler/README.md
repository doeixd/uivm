# `@doeixd/uivm-solid-compiler`

Build-only custom Solid 2 JSX compiler frontend, UIVM static field-demand extractor, and AOT lowering passes for [`@doeixd/uivm`](https://github.com/doeixd/uivm).

Exported from the umbrella package as `@doeixd/uivm/solid-compiler` and integrated into `uivmVitePlugin({ solid: "uivm", optimizer: true })`.

The standard Solid JSX toolchain also works with UIVM. Enable this compiler for its additional analysis or transformations. Query optimization is a separate option. Pass generated plans to the runtime as described in the [optimization guide](https://github.com/doeixd/uivm#find-and-reduce-wasted-work).

## Features

- **Zero native binaries**: Uses a thin `ParserAdapter` backed by TypeScript's `ts.createSourceFile` supporting `.tsx`, `.jsx`, `.ts`, and `.js`.
- **Dual-target Solid 2 codegen**: Emits hoisted `<template>` cloning + linear walker (`dom`), zero-DOM string concatenation (`ssr`), and in-place SSR adoption (`hydrate`) targeting `@doeixd/uivm/dom` runtime helpers (`_$template`, `_$walk`, `_$delegateEvent`, `_$ssr`, `_$hydrateAdopt`, etc.).
- **UIVM static field-demand extraction**: Traces `useView`, `useSurface`, `client.mount`, `defineSurface`, destructuring, aliases, `include()` count-only reads, and conservative `"*"` widening straight into `optimizeApplication({ graph, externalDemands })`.
- **UIVM AOT lowering passes**:
  1. Incremental lowering for eligible keyed lists (`<For each={list.rows()}>` -> `list.successKeys()` + `list.row(id)`).
  2. With `aotTemplates: true`, eligible `h.*` static subtree hoisting into `<template>` / `_$ssr`.
  3. Compile-time UIVM diagnostics (`UIVM401`–`UIVM403`).
- **Source maps & DEV attribution**: Emits valid v3 VLQ source maps and DEV-only passive WeakMap source attribution (`0 bytes` in production).
