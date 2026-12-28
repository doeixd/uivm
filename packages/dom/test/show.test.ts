import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSignal } from "solid-js";
import {
  createDraft,
  flush,
  h,
  mount,
  onCleanup,
  type BoundWriteHandleLike,
  type DraftTableLike,
} from "../src/index.js";
import { renderToHtml } from "../src/ssr.js";

let root: HTMLDivElement;
let warnSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  document.body.innerHTML = "";
  root = document.createElement("div");
  document.body.appendChild(root);
  warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  const warnings = warnSpy.mock.calls.map((args: unknown[]) => args.map(String).join(" "));
  warnSpy.mockRestore();
  expect(warnings).toEqual([]);
});

describe("h.show(when, render, fallback?)", () => {
  it("mounts truthy branch, preserves DOM node across truthy -> truthy updates, and toggles fallback cleanly", () => {
    const [msg, setMsg] = createSignal<string | null | undefined | false>("");
    let renderCalls = 0;
    let fallbackCalls = 0;
    let cleanups = 0;

    const handle = mount(root, () =>
      h.div([h.Class("host")], [
        h.show(
          () => msg(),
          (value) => {
            renderCalls++;
            onCleanup(() => {
              cleanups++;
            });
            return h.div([h.Class("alert"), h.Role("alert")], [h.text(value)]);
          },
          () => {
            fallbackCalls++;
            return h.span([h.Class("empty")], ["All good"]);
          },
        ),
      ]),
    );

    // Initial empty string is falsy -> renders fallback
    expect(renderCalls).toBe(0);
    expect(fallbackCalls).toBe(1);
    expect(root.querySelector(".alert")).toBeNull();
    expect(root.querySelector(".empty")?.textContent).toBe("All good");

    // Falsy -> truthy
    setMsg("Title is required");
    flush();
    expect(renderCalls).toBe(1);
    const alertEl = root.querySelector(".alert");
    expect(alertEl).not.toBeNull();
    expect(alertEl!.textContent).toBe("Title is required");
    expect(root.querySelector(".empty")).toBeNull();

    // Truthy -> truthy with a new message: MUST NOT tear down or recreate the DOM node!
    setMsg("Title must be under 140 characters");
    flush();
    expect(renderCalls).toBe(1);
    expect(cleanups).toBe(0);
    expect(root.querySelector(".alert")).toBe(alertEl);
    expect(alertEl!.textContent).toBe("Title must be under 140 characters");

    // Truthy -> null/false/undefined -> unmounts truthy branch (running onCleanup) & mounts fallback
    setMsg(undefined);
    flush();
    expect(cleanups).toBe(1);
    expect(root.querySelector(".alert")).toBeNull();
    expect(root.querySelector(".empty")?.textContent).toBe("All good");
    expect(fallbackCalls).toBe(2);

    // Staying falsy (undefined -> false -> null -> "") does not remount fallback
    setMsg(false);
    flush();
    setMsg(null);
    flush();
    setMsg("");
    flush();
    expect(fallbackCalls).toBe(2);

    // Falsy -> truthy again mounts fresh branch with updated value
    setMsg("Recovered error");
    flush();
    expect(renderCalls).toBe(2);
    expect(root.querySelector(".alert")?.textContent).toBe("Recovered error");

    handle.unmount();
    expect(cleanups).toBe(2);
  });

  it("treats numeric 0 as truthy and supports no fallback", () => {
    const [num, setNum] = createSignal<number | undefined>(0);

    const handle = mount(root, () =>
      h.div([], [h.show(() => num(), (v) => h.span([h.Class("num")], [h.text(() => `n=${v()}`)]))]),
    );

    const span = root.querySelector(".num");
    expect(span?.textContent).toBe("n=0");

    setNum(42);
    flush();
    expect(root.querySelector(".num")).toBe(span);
    expect(span?.textContent).toBe("n=42");

    setNum(undefined);
    flush();
    expect(root.querySelector(".num")).toBeNull();

    handle.unmount();
  });

  it("works identically in SSR via renderToHtml", () => {
    const truthyHtml = renderToHtml(() =>
      h.div([], [
        h.show(
          () => "Error <script>alert(1)</script>",
          (msg) => h.div([h.Class("field-error"), h.Role("alert")], [h.text(msg)]),
          () => h.span([], ["none"]),
        ),
      ]),
    );
    expect(truthyHtml).toContain('role="alert"');
    expect(truthyHtml).toContain('class="field-error"');
    expect(truthyHtml).toContain("Error &lt;script&gt;alert(1)&lt;/script&gt;");
    expect(truthyHtml).not.toContain("<script>");
    expect(truthyHtml).not.toContain("none");

    const falsyHtml = renderToHtml(() =>
      h.div([], [
        h.show(
          () => "" as string,
          (msg) => h.div([h.Class("field-error")], [h.text(msg)]),
          () => h.span([h.Class("ok")], ["Clean"]),
        ),
      ]),
    );
    expect(falsyHtml).toContain('<span class="ok">Clean</span>');
    expect(falsyHtml).not.toContain("field-error");

    const noFallbackHtml = renderToHtml(() =>
      h.div([], [h.show(() => null as string | null, (msg) => h.span([], [h.text(msg)]))]),
    );
    expect(noFallbackHtml).toBe("<div><!----></div>");
  });

  it("integrates seamlessly with createDraft defaults + rules + draft.error(field)", async () => {
    interface Issue {
      readonly id: string;
      readonly title: string;
      readonly status: "backlog" | "open";
      readonly seq: number;
      readonly version: number;
    }

    let seq = 0;
    let idSeq = 0;
    const issuesTable: DraftTableLike<Issue> = {
      __ivmTable: {
        name: "issues",
        keyColumn: "id",
        versionColumn: "version",
        defaultId: () => `iss-${++idSeq}`,
        defaults: () => ({
          status: "backlog",
          seq: ++seq,
        }),
        rules: {
          title: (v: string) => {
            if (v.trim().length === 0) return "Title is required";
            if (v.length > 10) return "Title too long";
            return true;
          },
        },
      },
    };

    const inserted: Partial<Issue>[] = [];
    const target: BoundWriteHandleLike<Issue, { readonly settled: Promise<void> }> = {
      table: issuesTable,
      insert(row) {
        inserted.push({ ...row });
        return { settled: Promise.resolve() };
      },
      patch() {
        return { settled: Promise.resolve() };
      },
    };

    const [draftState, setDraftState] = createSignal<{ readonly title: string }>({ title: "" });
    const draftSingleton = Object.assign(() => draftState(), {
      get: () => draftState(),
      set: (partial: Partial<{ readonly title: string }>) => {
        setDraftState((prev) => ({ ...prev, ...partial }));
      },
    });
    const draft = createDraft(draftSingleton);

    let errRenderCount = 0;
    const handle = mount(root, () =>
      h.div([], [
        h.show(
          () => draft.error("title"),
          (msg) => {
            errRenderCount++;
            return h.div([h.Class("field-error"), h.Role("alert")], [h.text(msg)]);
          },
        ),
      ]),
    );

    expect(root.querySelector(".field-error")).toBeNull();

    // 1. Empty title -> rules fails -> h.show mounts error alert
    const res1 = draft.insert(target, { title: "   " });
    expect(res1).toBeUndefined();
    flush();
    const errEl = root.querySelector(".field-error");
    expect(errEl?.textContent).toBe("Title is required");
    expect(errRenderCount).toBe(1);

    // 2. Overlong title -> rules fails with different message -> SAME DOM node updated!
    const res2 = draft.insert(target, { title: "Way too long title!" });
    expect(res2).toBeUndefined();
    flush();
    expect(root.querySelector(".field-error")).toBe(errEl);
    expect(errEl?.textContent).toBe("Title too long");
    expect(errRenderCount).toBe(1);

    // 3. Valid partial row -> defaults + defaultId + versionColumn applied, error clears, row inserted!
    const seqBeforeValid = seq;
    const idBeforeValid = idSeq;
    const res3 = draft.insert(target, { title: "Ship v0.3" });
    expect(res3).toBeDefined();
    await res3!.settled;
    flush();

    expect(root.querySelector(".field-error")).toBeNull();
    expect(seq).toBe(seqBeforeValid + 1);
    expect(idSeq).toBe(idBeforeValid + 1);
    expect(inserted).toHaveLength(1);
    expect(inserted[0]).toEqual({
      id: `iss-${idBeforeValid + 1}`,
      title: "Ship v0.3",
      status: "backlog",
      seq: seqBeforeValid + 1,
      version: 1,
    });

    handle.unmount();
  });
});
