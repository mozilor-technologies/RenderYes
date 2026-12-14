---
"@renderyes/react": patch
---

Pin `@a2ui/react` to exactly `0.17.0` and `@a2ui/markdown-it` to `0.2.5`, so a
fresh install resolves one copy of `@a2ui/web_core`. `@renderyes/react` 0.4.0
allowed `@a2ui/react` `>=0.17.0 <0.18.0`, and 0.17.1, published after 0.4.0 was
tested, requires `web_core` ^0.18 while RenderYes allows only 0.17. Even on
0.17.0, its `@a2ui/markdown-it` `^0.2.5` resolves to 0.2.6, whose `web_core`
^0.18 peer made npm hoist 0.18 and nest a separate 0.17 copy under each of
RenderYes and the renderer. Two copies mean the catalog and the components it
is handed come from different class identities, which `AGENTS.md` rules out.
The install smoke test now checks for a single shared copy under npm, pnpm and
a lockfile-free install.
