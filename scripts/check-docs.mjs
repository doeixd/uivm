// Run after building so the checker sees the same public declarations as consumers.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

const read = file => fs.readFileSync(file, "utf8").replaceAll("\r", "");
const root = read("README.md");
const npmReadme = root.replace(/\]\((?!#|https?:)([^)]+)\)/g, (_, target) => {
  const file = target.split("#")[0];
  const kind = fs.statSync(file).isDirectory() ? "tree" : "blob";
  return `](https://github.com/doeixd/uivm/${kind}/main/${target})`;
});
if (process.argv.includes("--sync-readme")) {
  fs.writeFileSync("packages/uivm/README.md", npmReadme);
  console.log("Updated packages/uivm/README.md");
  process.exit(0);
}
assert(read("packages/uivm/README.md") === npmReadme, "Run npm run docs:sync after editing README.md");

const pkg = JSON.parse(read("packages/uivm/package.json"));
const files = Object.entries(pkg.exports).map(([key, entry]) => [
  pkg.name + key.slice(1), path.resolve("packages/uivm", entry.types),
]);
const program = ts.createProgram(files.map(([, file]) => file), {
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  target: ts.ScriptTarget.ES2022,
  skipLibCheck: true,
});
const checker = program.getTypeChecker();
const modules = new Map(files.map(([id, file]) => {
  const source = program.getSourceFile(file);
  assert(source, `Missing ${file}. Run npm run build first.`);
  const symbols = checker.getExportsOfModule(checker.getSymbolAtLocation(source));
  return [id, new Set(symbols.map(symbol => symbol.name))];
}));

const dir = "skills/uivm/references";
const reference = read(dir + "/api-reference.md");
const sections = reference.split(/^## `/m).slice(1);
const index = new Map([...reference.matchAll(/^\| \[([^\]]+)\]\(#[^)]+\) \| (\d+) \|/gm)]
  .map(([, id, count]) => [id, Number(count)]));
assert.deepEqual(new Set(index.keys()), new Set(modules.keys()), "API index");
assert.deepEqual(new Set(sections.map(s => s.split("`")[0])), new Set(modules.keys()), "API sections");
for (const section of sections) {
  const id = section.split("`")[0];
  const expected = modules.get(id);
  assert.equal(index.get(id), expected.size, id + " export count");
  const names = new Set([...section.matchAll(/^\| `([^`]+)` \|/gm)].map(m => m[1]));
  for (const [, origin, list] of section.matchAll(/^- Shared with \[([^\]]+)\].*? — (.*)$/gm)) {
    for (const [, name] of list.matchAll(/`([^`]+)`/g)) {
      assert(modules.get(origin)?.has(name), `${origin} does not export ${name}`);
      names.add(name);
    }
  }
  assert.deepEqual(names, expected, id + " documented exports");
}

// Check named imports even in partial snippets that rely on surrounding app code.
const docs = ["README.md", "docs/README.md", "examples/fullstack-vite-plus/README.md", "examples/solid-router-starter/README.md", "skills/uivm/SKILL.md",
  "docs/atomic-mutations.md", "docs/component-demand.md", "docs/projection-composition.md", "docs/navigation-warming.md",
  ...fs.readdirSync(dir).filter(file => file.endsWith(".md")).map(file => dir + "/" + file),
  ...fs.readdirSync("packages").map(name => "packages/" + name + "/README.md"),
];
let imports = 0;
for (const file of docs) {
  const markdown = read(file);
  for (const [, ext, code] of markdown.matchAll(/^```(tsx?|jsx?)\n([\s\S]*?)^```/gm)) {
    const source = ts.createSourceFile("snippet." + ext, code, ts.ScriptTarget.Latest);
    for (const diagnostic of source.parseDiagnostics) {
      const line = source.getLineAndCharacterOfPosition(diagnostic.start).line + 1;
      throw new Error(`${file}, snippet line ${line}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, " ")}`);
    }
    for (const node of source.statements) {
      if (!ts.isImportDeclaration(node)) continue;
      const id = node.moduleSpecifier.text;
      if (id !== pkg.name && !id.startsWith(pkg.name + "/")) continue;
      assert(modules.has(id), `${file}: unknown module ${id}`);
      const bindings = node.importClause?.namedBindings;
      if (!bindings || !ts.isNamedImports(bindings)) continue;
      for (const item of bindings.elements) {
        const name = (item.propertyName ?? item.name).text;
        assert(modules.get(id).has(name), `${file}: ${id} does not export ${name}`);
        imports++;
      }
    }
  }
}
console.log(`Checked ${modules.size} entry points and ${imports} named imports.`);
