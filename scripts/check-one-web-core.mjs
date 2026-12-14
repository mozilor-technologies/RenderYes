#!/usr/bin/env node
// Fail when `@renderyes/react` and the `@a2ui/react` it renders with load two
// different copies of `@a2ui/web_core`.
//
// Usage: node scripts/check-one-web-core.mjs <installed project directory>
//
// `Catalog`, `MessageProcessor` and `createSurface` live in web_core. RenderYes
// builds the catalog from the copy it resolves and hands it to components wired
// against the copy `@a2ui/react` resolves; two copies mean two class
// identities, and the failure is a view that renders nothing at runtime while
// every build and import succeeds (AGENTS.md, "Dependency constraints").
//
// It happened in 0.4.0: `@a2ui/react` 0.17.1, published after that release was
// tested, requires web_core ^0.18 while RenderYes allowed only 0.17, so a fresh
// install resolved one copy for each. The lockfile in this repo still pinned
// 0.17.0, so nothing here saw it. Only a consumer install can, which is why
// this runs inside the smoke test's scratch projects.
//
// It follows Node's own lookup (each `node_modules` from the package's real
// directory upward), so it is right for npm's hoisting and for pnpm's symlinked
// store alike, and it compares real paths rather than version numbers.
import { existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

function locate(fromDirectory, name) {
  let directory = realpathSync(fromDirectory);
  for (;;) {
    const candidate = join(directory, "node_modules", name);
    if (existsSync(join(candidate, "package.json"))) return realpathSync(candidate);
    const parent = dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}

const project = resolve(process.argv[2] ?? ".");
const renderyesReact = locate(project, "@renderyes/react");
if (!renderyesReact) throw new Error(`@renderyes/react is not installed under ${project}`);
const a2uiReact = locate(renderyesReact, "@a2ui/react");
if (!a2uiReact) throw new Error("@a2ui/react did not resolve from @renderyes/react");

const fromRenderYes = locate(renderyesReact, "@a2ui/web_core");
const fromRenderer = locate(a2uiReact, "@a2ui/web_core");
if (!fromRenderYes || !fromRenderer) throw new Error("@a2ui/web_core did not resolve");

if (fromRenderYes !== fromRenderer) {
  console.error(
    [
      "Two copies of @a2ui/web_core: RenderYes and the renderer would not share classes.",
      `  @renderyes/react loads ${fromRenderYes}`,
      `  @a2ui/react      loads ${fromRenderer}`,
      "Pin @a2ui/react in packages/react/package.json to a version whose web_core range",
      "matches the one @renderyes/react declares.",
    ].join("\n"),
  );
  process.exit(1);
}
