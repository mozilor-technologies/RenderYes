## What this changes, and why

<!-- The problem first, then the change. If there is an issue, link it. -->

## Checks

- [ ] `pnpm check` passes
- [ ] `pnpm smoke:install` passes — **required** if this touches a package's
      exports, its `files` list, or anything under `scripts/`
- [ ] A changeset is committed (`pnpm changeset`), or `pnpm changeset --empty`
      if this releases nothing
- [ ] Docs match the new behaviour. A change that makes a document wrong is not
      finished (`AGENTS.md`, "Definition of done")

## Boundaries

- [ ] Trust boundaries: this moves none, or each move is recorded in
      [`docs/PRODUCT.md`](../docs/PRODUCT.md) and named below. A boundary is
      what a model may see, what runs without the person's press, what fails
      open, and which fields can surface — for the planner and the agent alike
- [ ] Non-goals: this touches none, or `docs/PRODUCT.md` is updated and the
      change is named below

<!-- Name what moved and why. That is the interesting part of the review, not
     a problem with the change. -->

## Anything you want a reviewer to look at hardest

<!-- Optional. Naming your own uncertainty saves everyone a round trip. -->
