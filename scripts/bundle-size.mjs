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
    maxGzipKb: 33,
  },
  {
    name: "@doeixd/uivm/dom (tree-shaken)",
    virtualCode: `export { h, mount } from ${JSON.stringify(fromRoot("packages/dom/dist/index.js"))};`,
    external: [/^solid-js(\/.*)?$/, /^effect(\/.*)?$/],
    maxGzipKb: 21,
  },
  {
    name: "@doeixd/uivm/client (full barrel)",
    entry: fromRoot("packages/planner/dist/client-entry.js"),
    external: [/^@tanstack\/db(\/.*)?$/, /^effect(\/.*)?$/],
    maxGzipKb: 75,
  },
  {
    name: "@doeixd/uivm/client (tree-shaken)",
    virtualCode: `export { table, defineView, createClient } from ${JSON.stringify(fromRoot("packages/planner/dist/client-entry.js"))};`,
    external: [/^@tanstack\/db(\/.*)?$/, /^effect(\/.*)?$/],
    maxGzipKb: 30,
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
    maxGzipKb: 19,
  },
  {
    name: "@doeixd/uivm/router (full barrel)",
    entry: fromRoot("packages/planner/dist/router.js"),
    external: [/^@tanstack\/db(\/.*)?$/, /^effect(\/.*)?$/],
    maxGzipKb: 26,
  },
  {
    name: "@doeixd/uivm/router (tree-shaken)",
    virtualCode: `export { defineRoute, defineRouter, createRouter } from ${JSON.stringify(fromRoot("packages/planner/dist/router.js"))};`,
    external: [/^@tanstack\/db(\/.*)?$/, /^effect(\/.*)?$/],
    maxGzipKb: 11,
  },
  {
    name: "@doeixd/uivm/solid (own code)",
    entry: fromRoot("packages/dom/dist/solid.js"),
    external: [/^solid-js(\/.*)?$/, /^effect(\/.*)?$/],
    maxGzipKb: 12,
  },
  {
    name: "@doeixd/uivm/solid-router (own code)",
    entry: fromRoot("packages/dom/dist/solid-router.js"),
    external: [/^solid-js(\/.*)?$/, /^effect(\/.*)?$/],
    maxGzipKb: 12,
  },
  {
    name: "@doeixd/uivm/ssr (own code)",
    entry: fromRoot("packages/dom/dist/ssr.js"),
    external: [/^solid-js(\/.*)?$/, /^effect(\/.*)?$/],
    maxGzipKb: 25,
  },
];

let failed = false;
console.log("Bundle size report (minified / gzipped):");
for (const target of targets) {
  const virtualSpec = "virtual:uivm-size-entry";
  const resolvedVirtualId = "\0uivm-size-entry";
  const result = await build({
    logLevel: "silent",
    resolve: { conditions: ["browser"] },
    plugins: target.virtualCode
      ? [
          {
            name: "uivm-virtual-size-entry",
            enforce: "pre",
            resolveId(id) {
              if (id === virtualSpec || id.endsWith(virtualSpec)) return resolvedVirtualId;
              return null;
            },
            load(id) {
              return id === resolvedVirtualId ? target.virtualCode : null;
            },
          },
        ]
      : [],
    build: {
      write: false,
      minify: true,
      lib: {
        entry: target.virtualCode ? virtualSpec : target.entry,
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
