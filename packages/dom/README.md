# `@doeixd/uivm-dom`

This package connects UIVM live views to Solid 2. Use the JSX adapter in an existing Solid app or the typed `h` renderer in plain TypeScript. Both support keyed lists, reactive row values, pending writes, and failures.

For a live editor, read `list.allKeys()` and display `list.row(id).error()` alongside the value. For a summary, `successKeys()` includes successful entries only. See the [Solid guide](https://github.com/doeixd/uivm/blob/main/skills/uivm/references/dom-and-devtools.md#solid-jsx) for hook versions, providers, and ownership.

Most users should install `@doeixd/uivm` and import from `@doeixd/uivm/dom`, `@doeixd/uivm/solid`, `@doeixd/uivm/ssr`, `@doeixd/uivm/solid-router`, or `@doeixd/uivm/devtools`.
