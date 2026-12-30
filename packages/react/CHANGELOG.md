# @renderyes/react

## 0.8.0

### Patch Changes

- @renderyes/core@0.8.0
  - @renderyes/site-sdk@0.8.0

## 0.7.0

### Patch Changes

- @renderyes/site-sdk@0.7.0
  - @renderyes/core@0.7.0

## 0.6.0

### Patch Changes

- @renderyes/site-sdk@0.6.0
  - @renderyes/core@0.6.0

## 0.5.0

### Patch Changes

- b470b66: Two fixes to updating a view in place. A thread folded through
  `applyThreadEvent` holds only the newest card of each slot, so after a card
  replaced another the slot was known by the new card's id: a new React key, and
  the revised view remounted and lost its state, against what the docs promise.
  The newest card now carries its slot's history as `slotIds`, and `placeCard`
  opens the slot under the first id it held. And a later message set for a view
  on screen was applied to the live processor while React was rendering, which
  React reports as "Cannot update a component while rendering a different
  component"; so was disposing the processor when a view came off the screen.
  Both now happen in a layout effect, after the render and before the paint. The
  first message set is still processed during render, so the view is there on the
  first paint.
- @renderyes/site-sdk@0.5.0
  - @renderyes/core@0.5.0

## 0.4.1

### Patch Changes

- 2e66c52: Pin `@a2ui/react` to exactly `0.17.0` and `@a2ui/markdown-it` to `0.2.5`, so a
  fresh install resolves one copy of `@a2ui/web_core`. `@renderyes/react` 0.4.0
  allowed `@a2ui/react` `>=0.17.0 <0.18.0`, and 0.17.1, published after 0.4.0 was
  tested, requires `web_core` ^0.18 while RenderYes allows only 0.17. Even on
  0.17.0, its `@a2ui/markdown-it` `^0.2.5` resolves to 0.2.6, whose `web_core`
  ^0.18 peer made npm hoist 0.18 and nest a separate 0.17 copy under each of
  RenderYes and the renderer. Two copies mean the catalog and the components it
  is handed come from different class identities, which `AGENTS.md` rules out.
  The install smoke test now checks for a single shared copy under npm, pnpm and
  a lockfile-free install.
- @renderyes/core@0.4.1
  - @renderyes/site-sdk@0.4.1

## 0.4.0

### Minor Changes

- 2d865a4: `@renderyes/react` moves to A2UI 0.17 (`@a2ui/react` and `@a2ui/web_core`
  `>=0.17.0 <0.18.0`, from 0.10). Three things changed underneath, none of
  them in the host's API. The basic catalog's components (`Column`, `Text`,
  ...) are now custom elements from `@a2ui/web_core`, so they render inside the
  view's own element rather than as React components, and every registered
  component renders inside an `a2ui-react-<name>` host element with
  `display: contents`. The renderer no longer lets one child of a surface be
  rendered on its own, so the panel chrome (grip, pin, ×) is drawn from inside
  the view's root `Column`, which RenderYes now registers itself over the basic
  catalog's; a host that registers its own `Column` still wins, as before. And
  because the renderer keys every node by an instance id the surface assigns,
  one message processor now lives for the whole view and each later message
  set is applied to it in place, so a refined or reordered panel keeps its
  local state; the provider also keeps the same catalog across re-renders while
  the registrations are the same objects, so an inline `config` no longer
  rebuilds the view. A panel's own React state survives a refresh; state inside
  a component's A2UI children does not, which is the renderer's keying. The live
  processor survives React StrictMode's development double mount: the cleanup
  disposes it and the remount rebuilds it, where before a disposed surface
  rendered nothing and reported nothing.
- dc6fcae: `ViewThread` renders a thread of cards, one composed view per turn, fed from
  outside: for an agent's conversation. A card is `{ id, surfaceId, messages,
pinned?, replaces? }`. A card re-sent with a known id, or one whose
  `replaces` names an id a slot ever held, updates that slot in place and keeps
  its React key, so a revised view's panels keep their state; an unknown
  reference is added at the end; pinned cards sit above the turns.
  `useViewThread`, `placeCard`, `threadEntries` and `applyThreadEvent` (folds a
  stream, placing each `CARD` and ignoring the rest) expose the same rules for
  a host's own layout. `onAction` reports each press after the service or the
  host page handled it, with the card it came from and its status.

### Patch Changes

- Updated dependencies [3a394e1]
- Updated dependencies [46291e3]
  - @renderyes/core@0.4.0
  - @renderyes/site-sdk@0.4.0

## 0.3.0

### Minor Changes

- d881ac9: A visitor's press can run a write the host registered beside its reads. The
  capability catalog gains `actions` — `defineAction` / `compileActions` in
  `@renderyes/capability-catalog/server` — each with a purpose, a closed input
  schema, declared session keys, sources, and a policy (`authentication`,
  `requiredPermissions`, `confirm`). The planner manifest never carries them. A
  component's declared action may say which catalog action it `runs`; the browser
  then posts the press to the new visitor route `POST /api/actions`, and `act()`
  resolves to the service's answer. The server checks the published UI catalog
  wired that component and name to the action, resolves the session, validates
  the input, resolves identity from the session only, honours the host's veto,
  and — for `confirm: true` — answers first with a single-use token bound to the
  visitor and the exact input. Every run, refusal and failure is reported to the
  new `host.auditAction` hook and awaited; a host without one gets no actions.
  `ViewServerConfig` gains `actionRuntimes` and `actionConfirmations`; the publish
  summary reports `actionCount` and `unboundActions`. PRODUCT.md records the
  decision.
- d881ac9: A rendered component can carry what a visitor does from it back to the host.
  A component declares `actions` (`defineView` / `defineHostComponent`), raises
  one from inside with `useViewAction(name, context)`, and the host receives it
  through `onAction` on `ViewProvider` or `ViewSurface` as
  `{ name, surfaceId, sourceComponentId, timestamp, context }`. The service takes
  no part: composition stays read-only, the planner never sets or calls an
  action, and an undeclared name is dropped with a console warning. Declared
  actions are carried on the component definition, published in the site
  manifest, and included in the registration fingerprint.
- 394855b: Pasted prompts: a configurable length ceiling and the visitor's website address, read by code.

  - **Server:** `ViewServerConfig.maxPromptLength` raises or lowers the prompt ceiling (default
    `MAX_PROMPT_LENGTH`, 2000 characters). It is checked at construction and enforced before any
    provider is called, on the batch and streamed routes alike. An over-limit prompt throws
    `PromptTooLongError`: a `400` with `kind: "prompt-too-long"`, or a `RUN_ERROR` of that kind.
  - **Server:** `ViewServerConfig.promptExtraction: { websiteAddress: true | { ignoreHosts } }`
    returns the one website a prompt names as `extracted.websiteAddress` on a successful compose
    or reopen, and on `RUN_FINISHED`. Off by default. It is never in the plan, props, the planner
    contract, `onComposeMetrics` or `onModelCall`.
  - **Core:** `extractWebsiteAddress` and `normalizeWebsiteAddress`: deterministic, origin only,
    `http(s)` only, no credentials, email addresses, IP literals or `localhost`, and nothing when
    two sites are named. `RUN_FINISHED` gains an optional `extracted`.
  - **React:** `useViewCompose().extracted` holds the value for a host's handover link, re-checked
    on arrival. A fresh compose or reopen replaces it, a revision naming no site keeps it, and
    `reset` clears it. A new `errorKind`, `"prompt-too-long"`, tells the visitor to shorten a paste
    instead of saying the failure is not about their question.

  See "Pasted text, prompt length, and values read from a prompt" in `docs/PRODUCT.md` and
  `docs/INTEGRATION.md` §2.3.

- 25589c0: Show the visitor what a view was built from, and ask only for what is missing.

  - Every composed view now carries `understood`: each argument or filter field with declared values that its requests use, the values in effect, and the visitor's words that matched none of them (`notFound`, e.g. "Texas" against a region list without it). It is derived in code from the validated plan and the catalog, travels in the `__renderyes` envelope and on `ComposeResult`, and `ViewWorkspace` renders it as an editable "Based on" row (`ViewUnderstood`).
  - New refine operation `setInput` changes one of those inputs with no model call. It refuses any input without declared values (identity and session keys included) and any value outside the declared list; `refineComposedView` now also validates params against the capability's full input schema.
  - A required argument with declared values that the visitor did not state is asked for: a `needs-clarification` result with the declared values as `options` and `input` naming the field and a held plan. Nothing is fetched until the visitor picks; `answerClarification` applies the pick as a `setInput`. System One leaves such an argument out of its draft instead of deferring, and the planner contract lets a model leave it out instead of guessing.

### Patch Changes

- Updated dependencies [d881ac9]
- Updated dependencies [d881ac9]
- Updated dependencies [d881ac9]
- Updated dependencies [394855b]
- Updated dependencies [25589c0]
  - @renderyes/core@0.3.0
  - @renderyes/site-sdk@0.3.0

## 0.2.0

### Minor Changes

- e653d9a: `ViewPage` (and `ViewWorkspace`) renders a × on each panel of a multi-panel
  view that drops the panel through one `removeNode` refinement, never on a
  single-panel view, and `removePanels={false}` hides it under the same
  `resolveViewOwner` rule as `rearrange`. `SurfacePanels` gains `removable` and
  `onRemove`; chrome options gain `removeEnabled`.
- aafe0bb: System One's uncertain band asks instead of refusing when no language model
  is configured. A decision between the new `clarificationThreshold` (0.5) and
  `threshold` returns a `needs-clarification` result carrying two to four
  `candidates` — approved capabilities read from the catalog, the model's pick
  first — and the `classify` event records them as `candidateIds`. Composing
  the same prompt again with `capabilityId` set plans that capability from the
  catalog with no model call (`routeChosenCapability`, reason `chosen` on the
  `classify` event); the server rejects an id the catalog does not hold.

  `@renderyes/react` renders candidates as keyboard-reachable chips under the
  question with a "None of these — show me the full site" way out, adds
  `chooseCandidate(capabilityId)` to `useViewCompose`, and `fullSiteHref` to
  `ViewPage`. `@renderyes/planner` carries `chosenCapabilityId` on the planning
  context and `candidates` on its clarification result; `@renderyes/core` adds
  `ClarificationCandidate` and the `candidates` field on `RUN_ERROR` and a
  fell-back `RUN_FINISHED`.

### Patch Changes

- Updated dependencies [aafe0bb]
  - @renderyes/core@0.2.0
  - @renderyes/site-sdk@0.2.0

## 0.1.1

### Patch Changes

- First release published through npm trusted publishing. Every tarball now
  carries provenance linking it to the commit and workflow run that built it;
  0.1.0 was published by hand and cannot. No functional change to any package —
  the catalog-review serve script's comments were rewritten, nothing else under
  `packages/` or `apps/` moved.
- Updated dependencies
  - @renderyes/core@0.1.1
  - @renderyes/site-sdk@0.1.1
