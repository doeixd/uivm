# `@doeixd/uivm-core`

Wire protocol schemas (`effect/Schema`), Effect `AsyncResult` relational join/filter lifts, `LiveStream` interface, the `LiveValue` reactive bridge, and typed domain errors (`IvmAuthError`, `IvmValidationError`, `IvmNotFoundError`, `IvmConflictError`, `IvmOfflineError`, `IvmHydrationError`) for [`@doeixd/uivm`](https://github.com/doeixd/uivm#readme).

For message validation and packet envelopes, use `@doeixd/uivm/protocol`. Frame JSON codecs handle typed clocks and watermarks. Encode richer values inside application payloads explicitly.

Most users should install `@doeixd/uivm` and import from `@doeixd/uivm/core`.
