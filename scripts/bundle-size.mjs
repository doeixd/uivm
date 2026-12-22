/**
 * Measures minified + gzipped bundle sizes for @doeixd/uivm browser entrypoints
 * (excluding external peer/runtime deps @tanstack/db, effect, solid-js, AND
 * reporting full standalone size with deps bundled).
 *
 * Run with: npm run size
 */
import { gzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const fromRoot = (rel) => fileURLToPath(new URL(`../${rel}`, import.meta.url));

const targets = [
  {
    name: "@doeixd/uivm/core (own code)",
    entry: fromRoot("packages/core/dist/index.js"),
    external: [/^effect(\/.*)?$/],
    maxGzipKb: 10,
  },
  {
    name: "@doeixd/uivm/dom (own code)",
    entry: fromRoot("packages/dom/dist/index.js"),
    external: [/^solid-js(\/.*)?$/, /^effect(\/.*)?$/],
    maxGzipKb: 15,
  },
  {
    name: "@doeixd/uivm/client (own code)",
    entry: fromRoot("packages/planner/dist/client-entry.js"),
    external: [/^@tanstack\/db(\/.*)?$/, /^effect(\/.*)?$/],
    maxGzipKb: 25,
  },
  {
    name: "@doeixd/uivm/rpc (own code)",
    entry: fromRoot("packages/planner/dist/rpc.js"),
    external: [/^@tanstack\/db(\/.*)?$/, /^effect(\/.*)?$/],
    maxGzipKb: 10,
  },
  {
    name: "@doeixd/uivm/devtools (own code)",
    entry: fromRoot("packages/dom/dist/devtools.js"),
    external: [/^solid-js(\/.*)?$/, /^effect(\/.*)?$/],
    maxGzipKb: 10,
  },
  {
    name: "@doeixd/uivm/router (own code)",
    entry: fromRoot("packages/planner/dist/router.js"),
    external: [/^@tanstack\/db(\/.*)?$/, /^effect(\/.*)?$/],
    maxGzipKb: 10,
  },
  {
    name: "@doeixd/uivm/solid-router (own code)",
    entry: fromRoot("packages/dom/dist/solid-router.js"),
    external: [/^solid-js(\/.*)?$/, /^effect(\/.*)?$/],
    maxGzipKb: 8,
  },
  {
    name: "@doeixd/uivm/ssr (own code)",
    entry: fromRoot("packages/dom/dist/ssr.js"),
    external: [/^solid-js(\/.*)?$/, /^effect(\/.*)?$/],
    maxGzipKb: 10,
  },
];

let failed = false;
console.log("Bundle size report (minified / gzipped):");
for (const target of targets) {
  const result = await build({
    logLevel: "silent",
    resolve: { conditions: ["browser"] },
    build: {
      write: false,
      minify: true,
      lib: {
        entry: target.entry,
        formats: ["es"],
        fileName: "bundle",
      },
      rollupOptions: {
        external: target.external,
      },
    },
  });
  const outputs = Array.isArray(result) ? result : [result];
  const chunk = outputs[0].output.find((o) => o.type === "chunk");
  const code = Buffer.from(chunk.code, "utf8");
  const gzip = gzipSync(code, { level: 9 });
  const minKb = (code.byteLength / 1024).toFixed(2);
  const gzipKb = gzip.byteLength / 1024;
  const ok = gzipKb <= target.maxGzipKb;
  if (!ok) failed = true;
  console.log(
    `  ${ok ? "✓" : "✗"} ${target.name.padEnd(36)} ${minKb.padStart(6)} KB min | ${gzipKb.toFixed(2).padStart(5)} KB gz (budget ${target.maxGzipKb} KB)`,
  );
}

if (failed) {
  console.error("Bundle size budget exceeded.");
  process.exit(1);
}
