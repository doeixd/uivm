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
    maxGzipKb: 34,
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
    // Includes atomic transactions, optimistic overlays and shared demand owners.
    maxGzipKb: 104,
  },
  {
    name: "@doeixd/uivm/client (tree-shaken)",
    virtualCode: `export { table, defineView, createClient } from ${JSON.stringify(fromRoot("packages/planner/dist/client-entry.js"))};`,
    external: [/^@tanstack\/db(\/.*)?$/, /^effect(\/.*)?$/],
    excludeWarming: true,
    // Mutation settlement and priority changes are part of createClient.
    maxGzipKb: 53,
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
    // Includes atomic outcomes and adaptive decision summaries.
    maxGzipKb: 24.25,
  },
  {
    name: "@doeixd/uivm/devtools (read tracer)",
    entry: fromRoot("packages/uivm/dist/read-trace.js"),
    external: [],
    maxGzipKb: 1.5,
  },
  {
    name: "@doeixd/uivm/router (full barrel)",
    entry: fromRoot("packages/planner/dist/router.js"),
    external: [/^@tanstack\/db(\/.*)?$/, /^effect(\/.*)?$/],
    maxGzipKb: 34.25,
  },
  {
    name: "@doeixd/uivm/router (tree-shaken)",
    virtualCode: `export { defineRoute, defineRouter, createRouter } from ${JSON.stringify(fromRoot("packages/planner/dist/router.js"))};`,
    external: [/^@tanstack\/db(\/.*)?$/, /^effect(\/.*)?$/],
    maxGzipKb: 11.25,
  },
  {
    name: "@doeixd/uivm/warming (own code)",
    entry: fromRoot("packages/uivm/dist/warming.js"),
    external: [],
    // Observation, estimated reservations and adaptive ranking are optional.
    maxGzipKb: 5.5,
  },
  {
    name: "@doeixd/uivm/persistence (own code)",
    entry: fromRoot("packages/uivm/dist/persistence.js"),
    external: [/^@tanstack\/db(\/.*)?$/, /^effect(\/.*)?$/],
    maxGzipKb: 6,
  },
  {
    name: "@doeixd/uivm/solid (own code)",
    entry: fromRoot("packages/dom/dist/solid.js"),
    external: [/^solid-js(\/.*)?$/, /^effect(\/.*)?$/],
    maxGzipKb: 13,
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

async function measureTarget(target) {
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
  if (target.excludeWarming && Object.entries(chunk.modules).some(([path, info]) =>
    /(?:list-detail-warming|navigation-warming|detail-sweep|adaptive-warming|projection-composition|atomic-server|atomic-store|route-deltas|route-storage)\.js$/.test(path) && info.renderedLength > 0)) {
    throw new Error("The base client pulled in an optional warming, projection, server or storage module");
  }
  const code = Buffer.from(chunk.code, "utf8");
  const gzip = gzipSync(code, { level: 9 });
  return {
    minKb: (code.byteLength / 1024).toFixed(2),
    gzipKb: gzip.byteLength / 1024,
  };
}

for (const target of targets) {
  const { minKb, gzipKb } = await measureTarget(target);
  const ok = gzipKb <= target.maxGzipKb;
  if (!ok) failed = true;
  console.log(
    `  ${ok ? "✓" : "✗"} ${target.name.padEnd(36)} ${minKb.padStart(6)} KB min | ${gzipKb.toFixed(2).padStart(5)} KB gz (budget ${target.maxGzipKb} KB)`,
  );
}

const informationalTargets = [
  {
    name: "@doeixd/uivm/client (standalone, full)",
    entry: fromRoot("packages/planner/dist/client-entry.js"),
    external: [],
  },
  {
    name: "@doeixd/uivm/client (standalone, shaken)",
    virtualCode: `export { table, defineView, createClient } from ${JSON.stringify(fromRoot("packages/planner/dist/client-entry.js"))};`,
    external: [],
  },
  {
    name: "@doeixd/uivm/pipeline (own code)",
    entry: fromRoot("packages/planner/dist/pipeline-entry.js"),
    external: [/^@tanstack\/db(\/.*)?$/, /^effect(\/.*)?$/],
  },
  {
    name: "@doeixd/uivm/transports (own code)",
    entry: fromRoot("packages/planner/dist/transports/client.js"),
    external: [/^@tanstack\/db(\/.*)?$/, /^effect(\/.*)?$/],
  },
  {
    name: "@doeixd/uivm/codecs/binary (own code)",
    entry: fromRoot("packages/planner/dist/codecs/binary.js"),
    external: [/^@tanstack\/db(\/.*)?$/, /^effect(\/.*)?$/],
  },
];

console.log("\nInformational bundle sizes (not budgeted):");
for (const target of informationalTargets) {
  const { minKb, gzipKb } = await measureTarget(target);
  console.log(
    `  ℹ ${target.name.padEnd(40)} ${minKb.padStart(7)} KB min | ${gzipKb.toFixed(2).padStart(6)} KB gz`,
  );
}

if (failed) {
  console.error("Bundle size budget exceeded.");
  process.exit(1);
}
