import { bench, describe } from "vitest";
import { AsyncResult, clock, type Delta, type Entry, type LiveStream } from "@doeixd/uivm-core";
import { h, mount } from "../src/index.js";

interface BenchRow {
  id: string;
  title: string;
  done: boolean;
  priority: number;
  assignee: string;
  tag: string;
  score: number;
}

function makeBenchStream(count: number) {
  const entries = new Map<string, Entry<BenchRow, unknown>>();
  for (let i = 0; i < count; i++) {
    const id = `r${String(i).padStart(4, "0")}`;
    entries.set(
      id,
      AsyncResult.success(
        {
          id,
          title: `Task #${i}`,
          done: false,
          priority: i % 5,
          assignee: `user-${i % 10}`,
          tag: `tag-${i % 7}`,
          score: i * 3,
        },
        { waiting: false },
      ) as Entry<BenchRow, unknown>,
    );
  }
  const listeners = new Set<(deltas: readonly Delta<BenchRow, unknown>[]) => void>();
  const stream: LiveStream<BenchRow, unknown> & {
    emit(deltas: readonly Delta<BenchRow, unknown>[]): void;
  } = {
    keys: () => [...entries.keys()],
    get: (k) => entries.get(k),
    entries: () => entries,
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    emit(deltas) {
      for (const d of deltas) {
        const key = String(d.path[d.path.length - 1]);
        if (d.weight === 1) entries.set(key, d.value as Entry<BenchRow, unknown>);
        else entries.delete(key);
      }
      for (const l of [...listeners]) l(deltas);
    },
    dispose() {
      entries.clear();
      listeners.clear();
    },
  };
  return stream;
}

describe("@doeixd/uivm-dom benchmarks (#8)", () => {
  const sharedContainer = document.createElement("div");
  const sharedStream = makeBenchStream(500);
  const sharedHandle = mount(sharedContainer, () =>
    h.keyedList(sharedStream, {
      tag: "ul",
      render: (entry, key) =>
        h.li(
          [h.DataKey(key)],
          [
            h.matchEntry(entry, {
              onSuccess: (value, e) => [
                h.input([h.Type("checkbox"), h.Checked(() => value().done)]),
                h.span([h.Class("title")], [h.text(() => value().title)]),
                h.span([h.Class("assignee")], [h.text(() => value().assignee)]),
                h.span([h.Class("tag")], [h.text(() => value().tag)]),
                h.span([h.Class("prio")], [h.text(() => value().priority)]),
                h.span([h.Class("score")], [h.text(() => value().score)]),
                h.span([h.Class("waiting")], [h.text(() => (e().waiting ? "…" : ""))]),
              ],
            }),
          ],
        ),
    }),
  );

  let toggle = false;
  bench("single-column toggle in 500-row mounted list (column-granular store)", () => {
    toggle = !toggle;
    const key = "r0250";
    sharedStream.emit([
      {
        path: [key],
        value: AsyncResult.success(
          {
            id: key,
            title: "Task #250",
            done: toggle,
            priority: 0,
            assignee: "user-0",
            tag: "tag-5",
            score: 750,
          },
          { waiting: false },
        ) as Entry<BenchRow, unknown>,
        weight: 1,
        clock: clock(1n, 0),
      },
    ]);
  });

  bench("mount + unmount 200-row keyed list", () => {
    const container = document.createElement("div");
    const stream = makeBenchStream(200);
    const handle = mount(container, () =>
      h.keyedList(stream, {
        tag: "ul",
        render: (entry, key) =>
          h.li(
            [h.DataKey(key)],
            [
              h.matchEntry(entry, {
                onSuccess: (value) => [
                  h.span([h.Class("title")], [h.text(() => value().title)]),
                  h.span([h.Class("prio")], [h.text(() => value().priority)]),
                ],
              }),
            ],
          ),
      }),
    );
    handle.unmount();
  });

  void sharedHandle;
});
