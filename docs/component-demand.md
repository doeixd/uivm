# Component demand

Enable demand once for a group of Solid hooks. A hook borrows the same shared mount as an ordinary `useView`. A component does not need to start a second preload.

```tsx
import { createSolidHooks } from "@doeixd/uivm/solid"
import { client, issueDetail } from "./issues"

const { useView } = createSolidHooks(client, { demand: "auto" })

function IssueCard(props: { issueId: string }) {
  const issue = useView(issueDetail, {
    params: () => ({ issueId: props.issueId }),
    parkMs: 15_000,
  })
  return <article ref={issue.observeVisibility}>{issue.value()?.title}</article>
}
```

The factory also accepts a client accessor. Changing the client or query parameters transfers the card's priority to its next read. The old client keeps its own data. To enable one component, pass `demand: "auto"` directly to `useView`. To opt out of a factory default, pass `demand: false`.

## What determines priority?

| Event | Effect |
| --- | --- |
| Cold destination binds inside a critical navigation or priority scope | The existing read gets critical priority until readiness or cancellation. |
| Component mounts without a viewport signal | Its interest is user-visible. |
| Card remains outside the viewport for 100 ms | Its interest drops to background. Returning to the viewport raises it immediately. |
| Two components share the same read | A visible consumer keeps the physical cut at user-visible priority. |
| Tab becomes hidden | The scheduler pauses further speculative dispatch by default. Critical work and explicit priority dependencies can continue. |
| Last hook unmounts | The hook releases its interest. Existing `parkMs`, `maxParked` and client cache budgets control retention. Use `parkMs: 0` to dispose immediately. |

If a navigation is cancelled before the first frame, a component that still needs the read immediately resumes its viewport priority. Overlapping critical scopes keep the pending read critical until the last scope ends or the data arrives. A session reset retires the old navigation scopes and visibility bindings. When a surviving hook switches parameters or clients, it starts observing its element again.

Viewport tracking changes scheduling priority. It keeps the underlying subscription live so scrolling away cannot invalidate an editor or interrupt a pending write. An in-flight response can finish after the tab hides. The observer is shared per document and disconnected when its last element leaves. SSR creates no viewport observers. Browsers without IntersectionObserver treat a mounted card as visible.

## HTML-shaped TypeScript

```ts
import { bindViewDemand, h, onCleanup } from "@doeixd/uivm/dom"

function IssueCard(issueId: string) {
  const mounted = client.mount(issueDetail, { params: { issueId } })
  const interest = bindViewDemand(mounted)
  onCleanup(() => mounted.dispose())
  return h.article({ ref: interest.observeVisibility }, () => mounted.first()?.title ?? "")
}
```

`bindViewDemand` releases visibility tracking with the enclosing Solid owner. If called outside an owner, call `interest.dispose()` yourself. The binding borrows the mount. Its original owner remains responsible for parking or disposing it.

## Explicit requests

An eager request for an identical foreground read returns a `promoted` handle, even while the mount is waiting for its first frame. Releasing the handle leaves the component's subscription intact. Use the component's readiness signal to tell when the data arrives.

```ts
const interest = client.demand(issueDetail, { issueId }, { reason: "viewport" })
interest.setPriority("user-visible")
interest.setPriority("background")
interest.release()
```

`setPriority` can raise or lower this request. `promote` only raises it. Other owners keep their priority and deadlines. In DevTools, open **Queries → Execution → Demand** to check the winning priority, its reason and the number of visible owners. For example, `critical · pending destination · 0/2 visible` means navigation still needs that read even though both components are offscreen. The scheduler records promotions, demotions and suspensions for explicit requests. See [navigation warming](navigation-warming.md) for budgets, shared batches and adjacent reads.
