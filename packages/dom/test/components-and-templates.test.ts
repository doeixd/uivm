import { beforeEach, describe, expect, it } from "vitest";
import {
  AsyncResult,
  clock,
  type Delta,
  type Entry,
  type LiveStream,
} from "@doeixd/uivm-core";
import { createSignal, type Accessor } from "solid-js";
import {
  activeKeyedListCount,
  flush,
  h,
  mount,
  onCleanup,
} from "../src/index.js";
import { renderToHtml, renderToHtmlStream } from "../src/ssr.js";
import {
  createDevtoolsRecorder,
  createTemplate,
  defineComponent,
  getDirectNodeAttribution,
  getNodeAttribution,
  getTemplateGeneration,
  invalidateTemplateCache,
  trackFieldReads,
  withDevtools,
} from "../src/components-and-templates.js";

// ---------------------------------------------------------------------------
// Test helpers (Pulse-shaped CardRow & LiveStream fixture)
// ---------------------------------------------------------------------------

interface CommentSummaryStream {
  keys(): readonly string[];
  getBody(id: string): string | undefined;
}

interface CardRow {
  readonly id: string;
  readonly key: string;
  readonly title: string;
  readonly priority: string;
  readonly secretNote?: string;
  readonly locked?: boolean;
  readonly comments: CommentSummaryStream;
}

type Read<T> = () => T;

function makeComments(entries: ReadonlyArray<readonly [string, string]>): CommentSummaryStream {
  const map = new Map<string, string>(entries);
  return {
    keys: () => [...map.keys()],
    getBody: (id: string) => map.get(id),
  };
}

interface TestStream<A> extends LiveStream<A, unknown> {
  emit(deltas: readonly Delta<A, unknown>[]): void;
  setOrder(keys: readonly string[]): void;
  dispose(): void;
}

function makeStream<A>(initial: Record<string, Entry<A, unknown>> = {}) {
  const entries = new Map<string, Entry<A, unknown>>(Object.entries(initial));
  let order = [...entries.keys()];
  const listeners = new Set<(deltas: readonly Delta<A, unknown>[]) => void>();
  let orderVer = 0;

  const stream: TestStream<A> = {
    keys: () => [...order],
    get: (key) => entries.get(key),
    entries: () => entries,
    orderVersion: () => orderVer,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit(deltas) {
      for (const d of deltas) {
        const key = String(d.path[d.path.length - 1]);
        if (d.weight === 1) {
          if (!entries.has(key)) {
            order.push(key);
            orderVer++;
          }
          entries.set(key, d.value as Entry<A, unknown>);
        } else {
          entries.delete(key);
          const idx = order.indexOf(key);
          if (idx >= 0) {
            order.splice(idx, 1);
            orderVer++;
          }
        }
      }
      for (const listener of [...listeners]) listener(deltas);
    },
    setOrder(nextKeys) {
      order = [...nextKeys];
      orderVer++;
      for (const listener of [...listeners]) listener([]);
    },
    dispose() {
      entries.clear();
      order = [];
    },
  } as TestStream<A>;

  return stream;
}

const succ = <A>(value: A, waiting = false): Entry<A, unknown> =>
  AsyncResult.success(value, { waiting }) as Entry<A, unknown>;

const delta = <A>(
  key: string,
  value: Entry<A, unknown>,
  weight: 1 | -1,
): Delta<A, unknown> => ({
  path: [key],
  value,
  weight,
  clock: clock(1n, 0),
});

async function readStreamToString(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let out = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    out += decoder.decode(value, { stream: true });
  }
  out += decoder.decode();
  return out;
}

let rootA: HTMLDivElement;
let rootB: HTMLDivElement;

beforeEach(() => {
  document.body.innerHTML = "";
  rootA = document.createElement("div");
  rootB = document.createElement("div");
  document.body.appendChild(rootA);
  document.body.appendChild(rootB);
});

// ---------------------------------------------------------------------------
// 1. `defineComponent` + `withDevtools` (Comment 1 §§1–2)
// ---------------------------------------------------------------------------

describe("defineComponent + withDevtools (Issue #2 Comment 1 §§1–2)", () => {
  it("renders identical DOM directly and through withDevtools with identical single-pass accessor counts", () => {
    const directCounts = { key: 0, title: 0, priority: 0, comments: 0 };
    const tracedCounts = { key: 0, title: 0, priority: 0, comments: 0 };

    const makeCard = (counts: typeof directCounts) =>
      defineComponent<Read<CardRow>>("IssueCard", (b, issue) =>
        b.article([b.Class("issue-card")], [
          b.header([
            b.span([b.Class("issue-key")], b.text(() => {
              counts.key++;
              return issue().key;
            })),
            b.h3(b.text(() => {
              counts.title++;
              return issue().title;
            })),
          ]),
          b.footer([
            b.span([b.Class("priority-badge")], b.text(() => {
              counts.priority++;
              return issue().priority;
            })),
            b.span([b.Class("comments-badge")], b.text(() => {
              counts.comments++;
              return issue().comments.keys().length;
            })),
          ]),
        ]),
      );

    const DirectCard = makeCard(directCounts);
    const TracedCard = makeCard(tracedCounts);
    expect(DirectCard.componentName).toBe("IssueCard");

    const [rowDirect, setRowDirect] = createSignal<CardRow>({
      id: "i1",
      key: "PUL-1",
      title: "Ship passive DevTools",
      priority: "high",
      secretNote: "TOP-SECRET-VALUE-DO-NOT-CAPTURE",
      comments: makeComments([["c1", "First comment"]]),
    });

    const [rowTraced, setRowTraced] = createSignal<CardRow>({
      id: "i1",
      key: "PUL-1",
      title: "Ship passive DevTools",
      priority: "high",
      secretNote: "TOP-SECRET-VALUE-DO-NOT-CAPTURE",
      comments: makeComments([["c1", "First comment"]]),
    });

    const recorder = createDevtoolsRecorder();
    const tracedH = withDevtools(h, recorder, { definitionId: "views.IssueCard" });

    const directHandle = mount(rootA, () => DirectCard(rowDirect));
    const tracedHandle = mount(rootB, () =>
      TracedCard.with(tracedH, trackFieldReads(rowTraced)),
    );

    // Byte-for-byte identical DOM output
    expect(rootB.innerHTML).toBe(rootA.innerHTML);

    // Exact same single-pass accessor invocation counts (no double invocation!)
    expect(tracedCounts).toEqual(directCounts);
    expect(tracedCounts).toEqual({ key: 1, title: 1, priority: 1, comments: 1 });

    // Edit title on both
    setRowDirect((prev) => ({ ...prev, title: "Ship passive DevTools v2" }));
    setRowTraced((prev) => ({ ...prev, title: "Ship passive DevTools v2" }));
    flush();

    expect(rootB.innerHTML).toBe(rootA.innerHTML);
    expect(tracedCounts).toEqual(directCounts);
    expect(tracedCounts).toEqual({ key: 2, title: 2, priority: 2, comments: 2 });

    // Private-by-default: zero row values or secrets captured anywhere in recorder!
    const serialized = JSON.stringify({
      bindings: [...recorder.bindings.values()],
      edges: recorder.edges,
      events: recorder.events,
    });
    expect(serialized).not.toContain("TOP-SECRET-VALUE-DO-NOT-CAPTURE");
    expect(serialized).not.toContain("Ship passive DevTools");
    expect(serialized).not.toContain("First comment");

    directHandle.unmount();
    tracedHandle.unmount();
    expect(activeKeyedListCount()).toBe(0);
  });

  it("increments computeCount without incrementing domWriteCount when formatted output is unchanged", () => {
    const [row, setRow] = createSignal<CardRow>({
      id: "i1",
      key: "PUL-42",
      title: "Trim me",
      priority: "medium",
      comments: makeComments([
        ["c1", "initial body"],
        ["c2", "second body"],
      ]),
    });

    const IssueCard = defineComponent<Read<CardRow>>("IssueCard", (b, issue) =>
      b.article([
        b.h3(b.text(() => issue().title.trim())),
        b.span([b.Class("comments-badge")], b.text(() => issue().comments.keys().length)),
      ]),
    );

    const recorder = createDevtoolsRecorder();
    const traced = withDevtools(h, recorder);

    const handle = mount(rootA, () =>
      IssueCard.with(traced, trackFieldReads(row)),
    );

    const h3 = rootA.querySelector("h3")!;
    const badgeSpan = rootA.querySelector(".comments-badge")!;
    const titleBinding = getDirectNodeAttribution(h3.firstChild)!;
    const countBinding = getDirectNodeAttribution(badgeSpan.firstChild)!;

    expect(titleBinding.kind).toBe("text");
    expect(titleBinding.deps).toEqual(["title"]);
    expect(titleBinding.computeCount).toBe(1);
    expect(titleBinding.domWriteCount).toBe(1);

    expect(countBinding.kind).toBe("text");
    expect(countBinding.deps).toEqual(["comments.keys().length"]);
    expect(countBinding.computeCount).toBe(1);
    expect(countBinding.domWriteCount).toBe(1);

    // 1. Edit comment body & title whitespace: both formatted outputs stay identical ("Trim me", "2")!
    setRow((prev) => ({
      ...prev,
      title: "   Trim me   ",
      comments: makeComments([
        ["c1", "edited body"],
        ["c2", "second body"],
      ]),
    }));
    flush();

    expect(h3.textContent).toBe("Trim me");
    expect(badgeSpan.textContent).toBe("2");
    expect(titleBinding.computeCount).toBe(2);
    expect(titleBinding.domWriteCount).toBe(1); // unchanged!
    expect(countBinding.computeCount).toBe(2);
    expect(countBinding.domWriteCount).toBe(1); // unchanged!

    // 2. Add a 3rd comment: count changes "2" -> "3", title still unchanged
    setRow((prev) => ({
      ...prev,
      comments: makeComments([
        ["c1", "edited body"],
        ["c2", "second body"],
        ["c3", "brand new"],
      ]),
    }));
    flush();

    expect(badgeSpan.textContent).toBe("3");
    expect(titleBinding.computeCount).toBe(3);
    expect(titleBinding.domWriteCount).toBe(1);
    expect(countBinding.computeCount).toBe(3);
    expect(countBinding.domWriteCount).toBe(2); // incremented!

    handle.unmount();
  });

  it("replaces obsolete field dependency edges cleanly when conditional branches switch", () => {
    const [showPriority, setShowPriority] = createSignal(true);
    const [row, setRow] = createSignal<CardRow>({
      id: "i1",
      key: "PUL-7",
      title: "Conditional deps",
      priority: "urgent",
      comments: makeComments([]),
    });
    const observedReads: string[] = [];

    const DynamicLabel = defineComponent<Read<CardRow>>("DynamicLabel", (b, issue) =>
      b.span(
        b.text(() => (showPriority() ? issue().priority : issue().title)),
      ),
    );

    const recorder = createDevtoolsRecorder();
    const traced = withDevtools(h, recorder);

    const handle = mount(rootA, () =>
      DynamicLabel.with(
        traced,
        trackFieldReads(row, (field) => observedReads.push(field)),
      ),
    );

    const span = rootA.querySelector("span")!;
    const textAttr = getDirectNodeAttribution(span.firstChild)!;

    expect(span.textContent).toBe("urgent");
    expect(textAttr.deps).toEqual(["priority"]);
    expect(textAttr.readCount).toBe(1);
    expect(observedReads).toEqual(["priority"]);

    // Switch conditional branch -> must replace ["priority"] with ["title"]!
    setShowPriority(false);
    flush();

    expect(span.textContent).toBe("Conditional deps");
    expect(textAttr.deps).toEqual(["title"]);
    expect(textAttr.deps).not.toContain("priority");
    expect(textAttr.readCount).toBe(2);
    expect(textAttr.computeCount).toBe(2);
    expect(textAttr.domWriteCount).toBe(2);

    // Mutate title -> still tracks ["title"] only
    setRow((prev) => ({ ...prev, title: "Updated title" }));
    flush();
    expect(span.textContent).toBe("Updated title");
    expect(textAttr.deps).toEqual(["title"]);

    handle.unmount();
  });

  it("attributes DOM nodes via WeakMap walking back to IssueCard and clears cleanly on unmount", () => {
    const [row] = createSignal<CardRow>({
      id: "i1",
      key: "PUL-9",
      title: "Inspector walk",
      priority: "low",
      comments: makeComments([["c1", "hi"]]),
    });

    const IssueCard = defineComponent<Read<CardRow>>("IssueCard", (b, issue) =>
      b.article([
        b.footer([
          b.span([b.Class("badge")], [
            b.text(() => issue().comments.keys().length),
            " comments", // static unattributed text node -> getNodeAttribution walks up!
          ]),
        ]),
      ]),
    );

    const recorder = createDevtoolsRecorder();
    const traced = withDevtools(h, recorder);

    const handle = mount(rootA, () =>
      IssueCard.with(traced, trackFieldReads(row)),
    );

    const article = rootA.querySelector("article")!;
    const footer = rootA.querySelector("footer")!;
    const badgeSpan = rootA.querySelector(".badge")!;
    const dynamicText = badgeSpan.childNodes[0]!;
    const staticText = badgeSpan.childNodes[1]!;

    const articleAttr = getDirectNodeAttribution(article)!;
    const footerAttr = getDirectNodeAttribution(footer)!;
    const badgeAttr = getNodeAttribution(badgeSpan)!;
    const dynTextAttr = getDirectNodeAttribution(dynamicText)!;

    expect(badgeAttr.componentName).toBe("IssueCard");
    expect(badgeAttr.tag).toBe("span");
    expect(dynTextAttr.componentName).toBe("IssueCard");
    expect(dynTextAttr.deps).toEqual(["comments.keys().length"]);

    // Direct attribution on static text is undefined, but getNodeAttribution walks up to badgeSpan -> IssueCard!
    expect(getDirectNodeAttribution(staticText)).toBeUndefined();
    expect(getNodeAttribution(staticText)).toBe(badgeAttr);

    // Structural parent->child edges recorded cleanly!
    expect(recorder.getParentOf(dynTextAttr.bindingId)).toBe(badgeAttr.bindingId);
    expect(recorder.getParentOf(badgeAttr.bindingId)).toBe(footerAttr.bindingId);
    expect(recorder.getParentOf(footerAttr.bindingId)).toBe(articleAttr.bindingId);
    expect(recorder.getChildrenOf(badgeAttr.bindingId)).toContain(dynTextAttr.bindingId);

    // Unmount clears WeakMap attribution and recorder metadata cleanly (zero strong leaks!)
    handle.unmount();

    expect(getNodeAttribution(badgeSpan)).toBeUndefined();
    expect(getDirectNodeAttribution(badgeSpan)).toBeUndefined();
    expect(getDirectNodeAttribution(dynamicText)).toBeUndefined();
    expect(getNodeAttribution(staticText)).toBeUndefined();
    expect(recorder.bindings.size).toBe(0);
    expect(recorder.edges.length).toBe(0);
    expect(recorder.activeOwners.size).toBe(0);
  });

  it("propagates lexical builder through nested Child.with(h, props) for both DevTools and custom test builders", () => {
    const PriorityBadge = defineComponent<Read<string>>("PriorityBadge", (b, priority) =>
      b.span([b.Class("priority")], b.text(() => priority())),
    );

    const IssueCard = defineComponent<Read<CardRow>>("IssueCard", (b, issue) =>
      b.article([
        b.h3(b.text(() => issue().title)),
        PriorityBadge.with(b, () => issue().priority),
      ]),
    );

    const [row] = createSignal<CardRow>({
      id: "i1",
      key: "PUL-11",
      title: "Nested composition",
      priority: "urgent",
      comments: makeComments([]),
    });

    // 1. Decorated DevTools builder
    const recorder = createDevtoolsRecorder();
    const traced = withDevtools(h, recorder);
    const handle = mount(rootA, () => IssueCard.with(traced, trackFieldReads(row)));

    const article = rootA.querySelector("article")!;
    const badgeSpan = rootA.querySelector("span.priority")!;
    const articleAttr = getDirectNodeAttribution(article)!;
    const badgeAttr = getDirectNodeAttribution(badgeSpan)!;
    const badgeTextAttr = getDirectNodeAttribution(badgeSpan.firstChild)!;

    expect(articleAttr.componentName).toBe("IssueCard");
    expect(badgeAttr.componentName).toBe("PriorityBadge");
    expect(badgeTextAttr.componentName).toBe("PriorityBadge");
    expect(badgeTextAttr.deps).toEqual(["priority"]);
    expect(recorder.getParentOf(badgeAttr.bindingId)).toBe(articleAttr.bindingId);

    handle.unmount();

    // 2. Isolated pure test builder (never touches DOM!)
    interface TestVNode {
      readonly tag: string;
      readonly attrs?: unknown;
      readonly children: unknown[];
    }
    const testBuilder = {
      Class: (cls: string) => ({ kind: "class", value: cls }),
      text: (v: unknown) => (typeof v === "function" ? (v as () => unknown)() : v),
      article: (children: unknown[]): TestVNode => ({ tag: "article", children }),
      h3: (child: unknown): TestVNode => ({ tag: "h3", children: [child] }),
      span: (attrs: unknown, child: unknown): TestVNode => ({
        tag: "span",
        attrs,
        children: [child],
      }),
    };

    const ast = IssueCard.with<TestVNode>(testBuilder, row);
    expect(ast).toEqual({
      tag: "article",
      children: [
        { tag: "h3", children: ["Nested composition"] },
        {
          tag: "span",
          attrs: [{ kind: "class", value: "priority" }],
          children: ["urgent"],
        },
      ],
    });
  });

  it("tracks reactive attrs, classes, props, styles without evaluating event handlers, and cleans up keyed list rows individually", () => {
    let clicks = 0;
    const stream = makeStream<CardRow>({
      i1: succ({
        id: "i1",
        key: "PUL-1",
        title: "One",
        priority: "high",
        locked: false,
        comments: makeComments([]),
      }),
      i2: succ({
        id: "i2",
        key: "PUL-2",
        title: "Two",
        priority: "low",
        locked: true,
        comments: makeComments([]),
      }),
    });

    const RowItem = defineComponent<Read<CardRow>>("RowItem", (b, issue) =>
      b.div(
        {
          class: () => (issue().priority === "high" ? "hot" : "cool"),
          "data-key": () => issue().key,
          style: () => ({ opacity: issue().locked ? "0.5" : "1" }),
          onClick: () => {
            clicks++;
          },
        },
        b.button([b.Disabled(() => Boolean(issue().locked))], b.text(() => issue().title)),
      ),
    );

    const recorder = createDevtoolsRecorder();
    const traced = withDevtools(h, recorder);

    const handle = mount(rootA, () =>
      traced.list(stream, {
        tag: "section",
        render: (entry) =>
          traced.matchEntry(entry, {
            onSuccess: (issue) => RowItem.with(traced, trackFieldReads(issue)),
          }),
      }),
    );

    // Event handler must NEVER be invoked during render!
    expect(clicks).toBe(0);
    expect(rootA.querySelectorAll("button").length).toBe(2);

    const row1Div = rootA.querySelector('[data-key="PUL-1"]')! as HTMLElement;
    const row2Div = rootA.querySelector('[data-key="PUL-2"]')! as HTMLElement;
    expect(getNodeAttribution(row1Div)?.componentName).toBe("RowItem");
    expect(getNodeAttribution(row2Div)?.componentName).toBe("RowItem");

    const row1OwnerId = getNodeAttribution(row1Div)!.ownerId;
    const row2OwnerId = getNodeAttribution(row2Div)!.ownerId;
    expect(row1OwnerId).not.toBe(row2OwnerId);

    // Remove row 1 -> ONLY row 1's bindings & node attributions are disposed!
    stream.emit([delta("i1", succ({} as CardRow), -1)]);
    expect(getNodeAttribution(row1Div)).toBeUndefined();
    expect(recorder.getBindingsByOwner(row1OwnerId)).toEqual([]);
    expect(getNodeAttribution(row2Div)?.componentName).toBe("RowItem");
    expect(recorder.getBindingsByOwner(row2OwnerId).length).toBeGreaterThan(0);

    // Click row 2 -> event handler fires normally
    row2Div.click();
    expect(clicks).toBe(1);

    handle.unmount();
    expect(recorder.bindings.size).toBe(0);
    expect(recorder.activeOwners.size).toBe(0);
    expect(activeKeyedListCount()).toBe(0);
  });

  it("reuses one lightweight proxy wrapper per component scope and preserves snapshot vs live h.text semantics", () => {
    const seenBuilders: unknown[] = [];
    const seenSpanFns: unknown[] = [];

    const SnapshotVsLive = defineComponent<Read<CardRow>>("SnapshotVsLive", (b, issue) => {
      seenBuilders.push(b);
      seenSpanFns.push(b.span);
      return b.div([
        b.span([b.Class("snap")], b.text(issue().title)),
        b.span([b.Class("live")], b.text(() => issue().title)),
      ]);
    });

    const [row1, setRow1] = createSignal<CardRow>({
      id: "1",
      key: "PUL-1",
      title: "Initial 1",
      priority: "low",
      comments: makeComments([]),
    });
    const [row2] = createSignal<CardRow>({
      id: "2",
      key: "PUL-2",
      title: "Initial 2",
      priority: "low",
      comments: makeComments([]),
    });

    const recorder = createDevtoolsRecorder();
    const traced = withDevtools(h, recorder);

    const handle = mount(rootA, () =>
      h.div([
        SnapshotVsLive.with(traced, row1),
        SnapshotVsLive.with(traced, row2),
      ]),
    );

    // Same lightweight scoped proxy & cached tag function reused across both instances (never per DOM node!)
    expect(seenBuilders.length).toBe(2);
    expect(seenBuilders[0]).toBe(seenBuilders[1]);
    expect(seenSpanFns[0]).toBe(seenSpanFns[1]);

    setRow1((prev) => ({ ...prev, title: "Updated 1" }));
    flush();

    expect(rootA.querySelector(".snap")!.textContent).toBe("Initial 1");
    expect(rootA.querySelector(".live")!.textContent).toBe("Updated 1");

    handle.unmount();
    expect(recorder.bindings.size).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 2. Experimental `createTemplate` / `h.template` (Comment 1 §3)
// ---------------------------------------------------------------------------

describe("createTemplate (Issue #2 Comment 1 §3)", () => {
  it("isolates two simultaneously mounted issues with zero captured first row or shared listeners", () => {
    const clicks: string[] = [];

    const CompactIssue = createTemplate<Read<CardRow>>("CompactIssue", (t, slot) =>
      t.article(
        [
          t.Class("card"),
          slot.class((issue) => ({ urgent: issue().priority === "urgent" })),
          slot.attr("data-key", (issue) => issue().key),
        ],
        [
          t.span(slot.text((issue) => issue().key)),
          t.h3(slot.text((issue) => issue().title)),
          t.span(slot.text((issue) => issue().comments.keys().length)),
          t.button(
            [
              t.Type("button"),
              slot.prop("disabled", (issue) => Boolean(issue().locked)),
              slot.on("click", (issue) => clicks.push(`${issue().key}:${issue().title}`)),
            ],
            "Open",
          ),
        ],
      ),
    );

    expect(CompactIssue.isTemplate).toBe(true);
    expect(CompactIssue.templateName).toBe("CompactIssue");
    expect(CompactIssue.slotCount).toBe(7);

    const [issue1, setIssue1] = createSignal<CardRow>({
      id: "1",
      key: "PUL-1",
      title: "Alpha",
      priority: "low",
      locked: false,
      comments: makeComments([["c1", "hi"]]),
    });
    const [issue2] = createSignal<CardRow>({
      id: "2",
      key: "PUL-2",
      title: "Beta",
      priority: "high",
      locked: false,
      comments: makeComments([
        ["c1", "a"],
        ["c2", "b"],
      ]),
    });

    const handle = mount(rootA, () =>
      h.div([CompactIssue(issue1), CompactIssue(issue2)]),
    );

    const cards = rootA.querySelectorAll("article");
    expect(cards.length).toBe(2);
    const [card1, card2] = [cards[0]!, cards[1]!];

    expect(card1.getAttribute("class")).toBe("card");
    expect(card1.getAttribute("data-key")).toBe("PUL-1");
    expect(card1.querySelector("h3")!.textContent).toBe("Alpha");
    expect(card2.getAttribute("data-key")).toBe("PUL-2");
    expect(card2.querySelector("h3")!.textContent).toBe("Beta");

    // Mutate issue 1 -> issue 2 must be completely unaffected!
    setIssue1({
      id: "1",
      key: "PUL-1",
      title: "Alpha Edited",
      priority: "urgent",
      locked: true,
      comments: makeComments([
        ["c1", "hi"],
        ["c2", "there"],
        ["c3", "three"],
      ]),
    });
    flush();

    expect(card1.getAttribute("class")).toBe("card urgent");
    expect(card1.querySelector("h3")!.textContent).toBe("Alpha Edited");
    expect(card1.querySelectorAll("span")[1]!.textContent).toBe("3");
    expect((card1.querySelector("button") as HTMLButtonElement).disabled).toBe(true);

    // Issue 2 completely untouched
    expect(card2.getAttribute("class")).toBe("card");
    expect(card2.getAttribute("data-key")).toBe("PUL-2");
    expect(card2.querySelector("h3")!.textContent).toBe("Beta");
    expect(card2.querySelectorAll("span")[1]!.textContent).toBe("2");
    expect((card2.querySelector("button") as HTMLButtonElement).disabled).toBe(false);

    // Click issue 2 button -> fires with issue 2's props (never issue 1!)
    card2.querySelector("button")!.click();
    expect(clicks).toEqual(["PUL-2:Beta"]);

    handle.unmount();
  });

  it("handles reorder, remove, and remount inside a keyed list with clean effect & listener disposal", () => {
    const clicks: string[] = [];
    let titleComputes = 0;

    const CompactCard = createTemplate<Read<CardRow>>((t, slot) =>
      t.article(
        [
          slot.attr("data-id", (issue) => issue().id),
          slot.on("click", (issue) => clicks.push(issue().id)),
        ],
        [
          t.span(slot.text((issue) => issue().key)),
          t.h3(slot.text((issue) => {
            titleComputes++;
            return issue().title;
          })),
        ],
      ),
    );

    const stream = makeStream<CardRow>({
      i1: succ({ id: "i1", key: "PUL-1", title: "First", priority: "low", comments: makeComments([]) }),
      i2: succ({ id: "i2", key: "PUL-2", title: "Second", priority: "high", comments: makeComments([]) }),
      i3: succ({ id: "i3", key: "PUL-3", title: "Third", priority: "medium", comments: makeComments([]) }),
    });

    const handle = mount(rootA, () =>
      h.list(stream, {
        tag: "section",
        render: (entry) =>
          h.matchEntry(entry, {
            onSuccess: (issue) => CompactCard(issue),
          }),
      }),
    );

    const firstEl = rootA.querySelector('[data-id="i1"]')! as HTMLElement;
    const secondEl = rootA.querySelector('[data-id="i2"]')! as HTMLElement;
    const thirdEl = rootA.querySelector('[data-id="i3"]')! as HTMLElement;

    expect([...rootA.querySelectorAll("article")].map((e) => e.getAttribute("data-id"))).toEqual([
      "i1",
      "i2",
      "i3",
    ]);

    // 1. Reorder: i3, i1, i2 -> preserves DOM element identity!
    stream.setOrder(["i3", "i1", "i2"]);
    const afterReorder = [...rootA.querySelectorAll("article")];
    expect(afterReorder).toEqual([thirdEl, firstEl, secondEl]);

    firstEl.click();
    expect(clicks).toEqual(["i1"]);

    // 2. Remove i1 -> detaches DOM, removes listener, disposes reactive effects!
    stream.emit([delta("i1", succ({} as CardRow), -1)]);
    expect([...rootA.querySelectorAll("article")].map((e) => e.getAttribute("data-id"))).toEqual([
      "i3",
      "i2",
    ]);
    // Clicking the detached element must NOT fire handler (listener was cleaned up!)
    firstEl.click();
    expect(clicks).toEqual(["i1"]);

    // 3. Remount i1 -> fresh clone with working reactive bindings & click listener
    const computesBeforeRemount = titleComputes;
    stream.emit([
      delta(
        "i1",
        succ({ id: "i1", key: "PUL-1", title: "Reborn", priority: "urgent", comments: makeComments([]) }),
        1,
      ),
    ]);
    const remountedFirst = rootA.querySelector('[data-id="i1"]')! as HTMLElement;
    expect(remountedFirst).not.toBe(firstEl);
    expect(remountedFirst.querySelector("h3")!.textContent).toBe("Reborn");
    expect(titleComputes).toBe(computesBeforeRemount + 1);

    remountedFirst.click();
    expect(clicks).toEqual(["i1", "i1"]);

    // Updating i1 updates remounted clone, NOT detached firstEl
    stream.emit([
      delta(
        "i1",
        succ({ id: "i1", key: "PUL-1", title: "Reborn v2", priority: "urgent", comments: makeComments([]) }),
        1,
      ),
    ]);
    expect(remountedFirst.querySelector("h3")!.textContent).toBe("Reborn v2");
    expect(firstEl.querySelector("h3")!.textContent).toBe("First");

    handle.unmount();
    expect(activeKeyedListCount()).toBe(0);
  });

  it("preserves empty and adjacent text slots accurately", () => {
    interface Pair {
      readonly a: Accessor<string>;
      readonly b: Accessor<string>;
    }

    const Adjacent = createTemplate<Pair>((t, slot) =>
      t.p([
        t.text("["),
        slot.text((p) => p.a()),
        slot.text((p) => p.b()),
        t.text("]"),
      ]),
    );

    const [a, setA] = createSignal("");
    const [b, setB] = createSignal("");

    const handle = mount(rootA, () => Adjacent({ a, b }));
    const p = rootA.querySelector("p")!;
    expect(p.childNodes.length).toBe(4);
    expect(p.textContent).toBe("[]");

    setB("world");
    flush();
    expect(p.textContent).toBe("[world]");
    expect(p.childNodes[1]!.textContent).toBe("");
    expect(p.childNodes[2]!.textContent).toBe("world");

    setA("hello ");
    flush();
    expect(p.textContent).toBe("[hello world]");
    expect(p.childNodes[1]!.textContent).toBe("hello ");
    expect(p.childNodes[2]!.textContent).toBe("world");

    setB("");
    flush();
    expect(p.textContent).toBe("[hello ]");

    handle.unmount();
  });

  it("produces isolated XSS-escaped HTML across concurrent SSR renders with zero leakage and supports skeleton generation invalidation", async () => {
    interface UserCardProps {
      readonly user: string;
      readonly bio: string;
      readonly role: string;
    }

    const UserCard = createTemplate<UserCardProps>((t, slot) =>
      t.article(
        [
          { class: "user-card" },
          slot.attr("data-user", (p) => p.user),
          slot.class((p) => `role-${p.role}`),
        ],
        [
          t.h3(slot.text((p) => p.user)),
          t.p([slot.text((p) => p.bio), slot.text((p) => ` (${p.role})`)]),
        ],
      ),
    );

    // Concurrent SSR streams + interleaved renderToHtml with adversarial XSS inputs
    const [htmlA, htmlB, syncC] = await Promise.all([
      readStreamToString(
        renderToHtmlStream(
          () =>
            UserCard({
              user: 'Alice "Admin"',
              bio: "<script>alert('a')</script>",
              role: "admin",
            }),
          { before: "<main>", after: "</main>" },
        ),
      ),
      readStreamToString(
        renderToHtmlStream(
          () =>
            UserCard({
              user: "Bob <Guest>",
              bio: "Hello & welcome 'Bob'",
              role: "guest",
            }),
          { before: "<main>", after: "</main>" },
        ),
      ),
      Promise.resolve().then(() =>
        renderToHtml(() =>
          UserCard({
            user: "Carol",
            bio: "Plain bio",
            role: "member",
          }),
        ),
      ),
    ]);

    expect(htmlA).toBe(
      '<main><article data-user="Alice &quot;Admin&quot;" class="user-card role-admin"><h3>Alice "Admin"</h3><p>&lt;script&gt;alert(\'a\')&lt;/script&gt; (admin)</p></article></main>',
    );
    expect(htmlB).toBe(
      '<main><article data-user="Bob &lt;Guest&gt;" class="user-card role-guest"><h3>Bob &lt;Guest&gt;</h3><p>Hello &amp; welcome \'Bob\' (guest)</p></article></main>',
    );
    expect(syncC).toBe(
      '<article data-user="Carol" class="user-card role-member"><h3>Carol</h3><p>Plain bio (member)</p></article>',
    );

    // Verify no cross-request leakage between A, B, and C
    expect(htmlA).not.toContain("Bob");
    expect(htmlB).not.toContain("Alice");
    expect(syncC).not.toContain("script");

    // Browser DOM rendering after SSR still works cleanly and rebuilds on generation bump
    const genBefore = getTemplateGeneration();
    const handle1 = mount(rootA, () =>
      UserCard({ user: "DOM-1", bio: "Client", role: "user" }),
    );
    expect(rootA.querySelector("h3")!.textContent).toBe("DOM-1");

    const genAfter = invalidateTemplateCache();
    expect(genAfter).toBe(genBefore + 1);

    const handle2 = mount(rootB, () =>
      UserCard({ user: "DOM-2", bio: "Client2", role: "admin" }),
    );
    expect(rootB.querySelector("h3")!.textContent).toBe("DOM-2");
    expect(rootB.querySelector("article")!.getAttribute("class")).toBe("user-card role-admin");

    handle1.unmount();
    handle2.unmount();
  });

  it("rejects unsupported impure and dynamic operations during template definition with actionable errors", () => {
    // 1. Live closure as child
    expect(() =>
      createTemplate<string>((t) => t.div((() => "dynamic") as any)),
    ).toThrow(/slot\.text|dynamic function child/i);

    // 2. Dynamic function in t.text()
    expect(() =>
      createTemplate<string>((t) => t.div(t.text((() => "dynamic") as any))),
    ).toThrow(/slot\.text/i);

    // 3. Forbidden dynamic control flow / portals / lists / refs
    expect(() =>
      createTemplate<string>((t) => (t as any).when(() => true, () => t.span("x"))),
    ).toThrow(/defineComponent/i);
    expect(() =>
      createTemplate<string>((t) => (t as any).list([], { render: () => t.span("x") })),
    ).toThrow(/defineComponent/i);
    expect(() =>
      createTemplate<string>((t) => (t as any).portal(document.body, () => t.span("x"))),
    ).toThrow(/defineComponent/i);
    expect(() =>
      createTemplate<string>((t) => t.button([(t as any).OnClick(() => {})], "x")),
    ).toThrow(/slot\.on/i);

    // 4. Inline dynamic prop / event / ref / bind in props object
    expect(() =>
      createTemplate<string>((t) => t.div({ title: () => "live" } as any)),
    ).toThrow(/slot\./i);
    expect(() =>
      createTemplate<string>((t) => t.button({ onClick: () => {} } as any, "Click")),
    ).toThrow(/slot\.on/i);
    expect(() =>
      createTemplate<string>((t) => t.div({ ref: () => {} } as any)),
    ).toThrow(/defineComponent/i);
    expect(() =>
      createTemplate<string>((t) => t.input({ bind: { get: () => "", set: () => {} } } as any)),
    ).toThrow(/slot\.prop|defineComponent/i);

    // 5. Live DOM Node embedded inside skeleton
    expect(() =>
      createTemplate<string>((t) => t.div(document.createElement("span") as any)),
    ).toThrow(/live DOM Node/i);

    // 6. Misplaced slots
    expect(() =>
      createTemplate<string>((t, slot) =>
        t.div([slot.attr("id", (p) => p), slot.text((p) => p) as any], "x"),
      ),
    ).toThrow(/must be passed as a child/i);
    expect(() =>
      createTemplate<string>((t, slot) => t.div("hello", slot.attr("id", (p) => p) as any)),
    ).toThrow(/first \(attributes\) argument/i);

    // 7. Forbidden raw HTML props and custom elements
    expect(() =>
      createTemplate<string>((t, slot) =>
        t.div([slot.attr("innerHTML", (p) => p)]),
      ),
    ).toThrow(/forbidden/i);
    expect(() =>
      createTemplate<string>((t) => (t as any)["my-widget"]()),
    ).toThrow(/custom element|defineComponent/i);

    // 8. Non-element return value
    expect(() =>
      createTemplate<string>((() => "not-an-element") as any),
    ).toThrow(/must return a static element/i);

    expect(activeKeyedListCount()).toBe(0);
  });

  it("supports multi-level defineComponent composition with reactive props, children, event handlers, and unmount cleanup", () => {
    const cleanups: string[] = [];
    const clicked: string[] = [];

    const InnerButton = defineComponent<{
      readonly label: Accessor<string>;
      readonly onPress: () => void;
    }>("InnerButton", (b, props) => {
      onCleanup(() => cleanups.push("InnerButton"));
      return b.button(
        { type: "button", onClick: props.onPress },
        b.text(() => props.label()),
      );
    });

    const MiddleCard = defineComponent<{
      readonly title: Accessor<string>;
      readonly children: unknown;
    }>("MiddleCard", (b, props) => {
      onCleanup(() => cleanups.push("MiddleCard"));
      return b.section([b.Class("middle-card")], [
        b.h4(b.text(() => props.title())),
        b.div([b.Class("slot-body")], props.children as any),
      ]);
    });

    const OuterShell = defineComponent<{
      readonly title: Accessor<string>;
      readonly actionLabel: Accessor<string>;
      readonly onAction: () => void;
    }>("OuterShell", (b, props) => {
      onCleanup(() => cleanups.push("OuterShell"));
      return b.main([
        MiddleCard.with(b, {
          title: props.title,
          children: InnerButton.with(b, {
            label: props.actionLabel,
            onPress: props.onAction,
          }),
        }),
      ]);
    });

    const [title, setTitle] = createSignal("Initial Heading");
    const [label, setLabel] = createSignal("Run");
    const recorder = createDevtoolsRecorder();
    const traced = withDevtools(h, recorder);

    const handle = mount(rootA, () =>
      OuterShell.with(traced, {
        title,
        actionLabel: label,
        onAction: () => clicked.push(label()),
      }),
    );

    const mainEl = rootA.querySelector("main")!;
    const sectionEl = rootA.querySelector("section.middle-card")!;
    const btnEl = rootA.querySelector("button")!;

    expect(getNodeAttribution(mainEl)?.componentName).toBe("OuterShell");
    expect(getNodeAttribution(sectionEl)?.componentName).toBe("MiddleCard");
    expect(getNodeAttribution(btnEl)?.componentName).toBe("InnerButton");
    expect(rootA.querySelector("h4")!.textContent).toBe("Initial Heading");
    expect(btnEl.textContent).toBe("Run");

    // Reactive updates across levels + event handler
    setTitle("Updated Heading");
    setLabel("Execute");
    flush();

    expect(rootA.querySelector("h4")!.textContent).toBe("Updated Heading");
    expect(btnEl.textContent).toBe("Execute");
    btnEl.click();
    expect(clicked).toEqual(["Execute"]);

    // Unmount cleans up all 3 component levels (LIFO order) and clears WeakMap attributions
    handle.unmount();
    expect(cleanups).toEqual(["MiddleCard", "InnerButton", "OuterShell"]);
    expect(getNodeAttribution(mainEl)).toBeUndefined();
    expect(getNodeAttribution(sectionEl)).toBeUndefined();
    expect(getNodeAttribution(btnEl)).toBeUndefined();
    expect(recorder.bindings.size).toBe(0);
  });

  it("trackFieldReads handles Object.freeze()d nested objects/methods, computed getters, and multiple reads in one pass", () => {
    interface FrozenRow {
      readonly first: string;
      readonly last: string;
      readonly fullName: string;
      readonly meta: { readonly role: string; readonly tier: number };
      readonly comments: { keys(): readonly string[] };
    }

    const makeFrozenRow = (first: string, last: string, role: string, count: number): FrozenRow => {
      const keys = Object.freeze(Array.from({ length: count }, (_, i) => `c${i}`));
      const row = {
        first,
        last,
        get fullName() {
          return `${this.first} ${this.last}`;
        },
        meta: Object.freeze({ role, tier: 2 }),
        comments: Object.freeze({ keys: () => keys }),
      };
      return Object.freeze(row);
    };

    const [row, setRow] = createSignal(makeFrozenRow("Ada", "Lovelace", "admin", 2));
    const recorder = createDevtoolsRecorder();
    const traced = withDevtools(h, recorder);

    const Profile = defineComponent<Read<FrozenRow>>("Profile", (b, user) =>
      b.div([
        b.span([b.Class("full")], b.text(() => user().fullName)),
        b.span([b.Class("multi")], b.text(() => `${user().meta.role}:${user().meta.role.toUpperCase()}`)),
        b.span([b.Class("cnt")], b.text(() => user().comments.keys().length)),
      ]),
    );

    const handle = mount(rootA, () => Profile.with(traced, trackFieldReads(row)));

    const fullAttr = getDirectNodeAttribution(rootA.querySelector(".full")!.firstChild)!;
    const multiAttr = getDirectNodeAttribution(rootA.querySelector(".multi")!.firstChild)!;
    const cntAttr = getDirectNodeAttribution(rootA.querySelector(".cnt")!.firstChild)!;

    expect(rootA.querySelector(".full")!.textContent).toBe("Ada Lovelace");
    expect(fullAttr.deps).toEqual(["fullName"]);
    expect(fullAttr.readCount).toBe(1);

    expect(rootA.querySelector(".multi")!.textContent).toBe("admin:ADMIN");
    // Deduplicated deps while readCount accurately reflects both reads!
    expect(multiAttr.deps).toEqual(["meta.role"]);
    expect(multiAttr.readCount).toBe(2);

    expect(rootA.querySelector(".cnt")!.textContent).toBe("2");
    expect(cntAttr.deps).toEqual(["comments.keys().length"]);

    setRow(makeFrozenRow("Grace", "Hopper", "owner", 4));
    flush();

    expect(rootA.querySelector(".full")!.textContent).toBe("Grace Hopper");
    expect(rootA.querySelector(".multi")!.textContent).toBe("owner:OWNER");
    expect(rootA.querySelector(".cnt")!.textContent).toBe("4");

    handle.unmount();
    expect(recorder.bindings.size).toBe(0);
  });

  it("h.template / createTemplate supports slot.style, boolean/aria attrs, static indeterminate prop, 3+ isolated clones, and cleanup on removal", () => {
    interface WidgetProps {
      readonly id: string;
      readonly label: Accessor<string>;
      readonly accent: Accessor<string | undefined>;
      readonly active: Accessor<boolean>;
      readonly onSelect: (id: string) => void;
    }

    const events: string[] = [];

    const Widget = h.template<WidgetProps>("Widget", (t, slot) =>
      t.div(
        [
          t.Class("widget"),
          t.Style({ display: "flex", gap: "4px" }),
          slot.class((p) => ({ "is-active": p.active() })),
          slot.style((p) => ({
            backgroundColor: p.active() ? "rgb(0, 128, 0)" : undefined,
            "--accent": p.accent(),
          })),
          slot.attr("aria-pressed", (p) => p.active()),
          slot.attr("hidden", (p) => !p.active()),
          slot.on("click", (p) => p.onSelect(p.id)),
        ],
        [
          t.input([t.Type("checkbox"), { indeterminate: true }]),
          t.span(slot.text((p) => p.label())),
        ],
      ),
    );

    // 6 user slots (class, style, aria-pressed, hidden, click, text) — excludes internal static-prop
    expect(Widget.slotCount).toBe(6);

    const [l1, setL1] = createSignal("One");
    const [a1, setA1] = createSignal<string | undefined>("#f00");
    const [act1, setAct1] = createSignal(true);

    const [l2] = createSignal("Two");
    const [a2] = createSignal<string | undefined>("#0f0");
    const [act2] = createSignal(false);

    const [l3] = createSignal("Three");
    const [a3] = createSignal<string | undefined>("#00f");
    const [act3] = createSignal(true);

    const h1 = mount(rootA, () =>
      Widget({ id: "w1", label: l1, accent: a1, active: act1, onSelect: (id) => events.push(id) }),
    );
    const h2 = mount(rootB, () =>
      h.div([
        Widget({ id: "w2", label: l2, accent: a2, active: act2, onSelect: (id) => events.push(id) }),
        Widget({ id: "w3", label: l3, accent: a3, active: act3, onSelect: (id) => events.push(id) }),
      ]),
    );

    const el1 = rootA.querySelector(".widget") as HTMLElement;
    const [el2, el3] = [...rootB.querySelectorAll(".widget")] as HTMLElement[];

    // Static indeterminate prop preserved across all clones!
    expect((el1.querySelector("input") as HTMLInputElement).indeterminate).toBe(true);
    expect((el2.querySelector("input") as HTMLInputElement).indeterminate).toBe(true);
    expect((el3.querySelector("input") as HTMLInputElement).indeterminate).toBe(true);

    // Styles merged with static styles + boolean & aria attrs
    expect(el1.style.display).toBe("flex");
    expect(el1.style.backgroundColor).toBe("rgb(0, 128, 0)");
    expect(el1.style.getPropertyValue("--accent")).toBe("#f00");
    expect(el1.getAttribute("aria-pressed")).toBe("true");
    expect(el1.hasAttribute("hidden")).toBe(false);

    expect(el2.style.backgroundColor).toBe("");
    expect(el2.style.getPropertyValue("--accent")).toBe("#0f0");
    expect(el2.getAttribute("aria-pressed")).toBe("false");
    expect(el2.hasAttribute("hidden")).toBe(true);

    // Mutate clone 1 -> removes dynamic backgroundColor & --accent, preserves static display:flex, zero effect on clones 2 & 3!
    setAct1(false);
    setA1(undefined);
    setL1("One Updated");
    flush();

    expect(el1.style.display).toBe("flex");
    expect(el1.style.backgroundColor).toBe("");
    expect(el1.style.getPropertyValue("--accent")).toBe("");
    expect(el1.getAttribute("aria-pressed")).toBe("false");
    expect(el1.hasAttribute("hidden")).toBe(true);
    expect(el1.querySelector("span")!.textContent).toBe("One Updated");

    // Clones 2 & 3 completely isolated
    expect(el3.style.backgroundColor).toBe("rgb(0, 128, 0)");
    expect(el3.style.getPropertyValue("--accent")).toBe("#00f");
    expect(el3.querySelector("span")!.textContent).toBe("Three");

    // Independent event handlers
    el1.click();
    el2.click();
    el3.click();
    expect(events).toEqual(["w1", "w2", "w3"]);

    // Unmount clone 1 -> listener removed & effects disposed!
    h1.unmount();
    el1.click();
    setL1("Ignored After Unmount");
    flush();
    expect(events).toEqual(["w1", "w2", "w3"]);
    expect(el1.querySelector("span")!.textContent).toBe("One Updated");

    // SSR rendering of slot.style works cleanly
    const ssrHtml = renderToHtml(() =>
      Widget({ id: "ssr", label: () => "SSR", accent: () => "#abc", active: () => true, onSelect: () => {} }),
    );
    expect(ssrHtml).toMatch(/display:\s*flex/);
    expect(ssrHtml).toMatch(/--accent:\s*#abc/);
    expect(ssrHtml).toContain('aria-pressed="true"');

    h2.unmount();
  });
});
