# Trace a navigation without changing the read

Available on main. Use `planRead` for a passive recommendation or `createReadTracer` to compare that recommendation with an actual navigation. Neither creates a subscription to a view, changes priority, nor warms a destination.

```ts
import { createReadTracer, planRead } from "@doeixd/uivm/devtools"

const destination = { projectId: "p-core", issueId: "solid-5791" }
const evidence = client.coverage(issueDetail, destination)
const decision = planRead(evidence, issueDetail.plan)
console.log(decision.display, decision.gaps, decision.request)
console.log(decision.action, decision.reason, decision.missing)

const traces = createReadTracer(client, { limit: 32 })
const visit = traces.begin(issueDetail, destination)
// Navigate as usual. Mark these points when the destination actually renders.
// visit.mark("visible")
// visit.mark("editable")
// visit.finish()
```

Start before handing control to the router. Supply a view definition and one scalar value for every declared parameter. Mark visibility when the **new** title appears, editability when its editor is enabled and completion when the screen meets your readiness condition. The first mark wins. Call `visit.cancel()` on an abandoned transition. Use one recorder per independently navigating outlet.

Read `traces.snapshot()` for a detached copy of the latest visits. Starting a new visit cancels the previous unfinished visit. Late marks from a previous handle are ignored. A session reset clears history and advances the generation. Call `traces.dispose()` on teardown. The recorder stores at most 32 visits by default, configurable from 1 through 256. Use `{ now: () => clock.now }` for deterministic replay with a monotonic millisecond clock.

## Read the evidence

| Decision | Evidence | Meaning |
| --- | --- | --- |
| `adopt` | Live, complete or confirmed empty exact read | A compatible live result exists. Empty is a valid answer. |
| `join` | Exact read loading, possibly alongside a preview | The exact request already exists. A different cut can supply the visible header. |
| `seed` | Complete live batch member | The member can seed the requested detail. Keep exact reconciliation. |
| `subscribe` | Projection alone, restoration, failure, stale or absent evidence | The target still needs confirmation. |

`coverage.pendingCutId` identifies an in-flight exact request when a different source is reported. A preview's `cutId` still identifies its donor. The recorder excludes both IDs, raw parameter values, URLs and row contents from snapshots. Decisions include declared missing field names. Coverage is point-in-time evidence and confers no editing permission.

Pass the target plan to include relation and ordered-window gaps. For example, a live batch member can supply every editor field while `request` still says `"exact"` to establish ongoing ownership. A projection with a title alone can display that title while `gaps.membership` remains true. `editorReady` describes evidence for rendering. The server must still authorize and version the write.

The tracer records a smaller decision at the start of a visit. Compare its `confirmed` field with `settled?.confirmed` after finishing to distinguish a hit at intent from coverage acquired during navigation. The finish sample describes the current cache. It does not timestamp the first exact frame.

The observed path records a foreground mount, preload adoption, batch seed or parameter change. A frame timestamp means the client received a frame, before rendering or confirmation. Measured bytes cover attributed frames only. Check `unmeasuredFrames` before interpreting a zero byte count. With no frame before completion, a confirmed hit may have rendered entirely from a live source. The interval before a frame can include queuing, transport and server execution. This tracer does not separate those costs.

## Reproduce in Pulse

In `examples/fullstack-vite-plus`, run the benchmark with Chrome installed.

```powershell
$env:CHANNEL = "chrome"
$env:MODES = "reuse,both"
$env:ROUNDS = "1"
$env:STEPS = "4"
$env:STEP_WAIT = "4500"
$env:DELAY = "2000"
$env:REPORT_JSON = "1"
npm run bench:navigation
```

Inspect the `RESULT` line under `samples[mode][round].first.trace` and `samples[mode][round].repeat[step].trace`. The benchmark records the click, checks the displayed issue key and waits for both the editor and comment input. The instrumentation is limited to the benchmark build.

### One confirmed hit and one slow step

In a local Chrome run with those settings, the first three steps in `both` were confirmed exact reads. They became editable in 42, 33 and 28 ms. The fourth had a preview and a pending exact read. Times below are rounded milliseconds from the start of the trace.

| Step | Recommendation | Observed | Mounted | Visible | First frame | Editable |
| --- | --- | --- | ---: | ---: | ---: | ---: |
| First, preview reuse only | subscribe | mount | 10 | 29 | 2,052 | 2,068 |
| First, warming enabled | adopt | preload | 11 | 42 | none before completion | 42 |
| Fourth, warming enabled | join | preload | 7 | 26 | 2,180 | 2,196 |

The fourth step rendered the header promptly. Most of the wait was before the first detail frame. Only 16 ms elapsed between that event and an editable title. The next experiment is to track how much progress the outward sweep keeps across steps. A single run does not establish a latency distribution or prove why the request was still pending.
