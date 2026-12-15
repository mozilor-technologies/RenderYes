# @renderyes/agent

## 0.5.0

### Minor Changes

- 602bc61: Adds `@renderyes/agent`: a conversation agent that uses the owner's tools and
  shows RenderYes views as cards in the thread. A mission mode works through
  guided steps and carries on as a free conversation once they are done. Tools
  marked `confirm` run only on the person's press; there are per-turn records, an
  analytics feed and owner routes, limits, sign-in hand-over, cross-origin
  support, and Postgres stores and a lock for production. It joins the release
  group, so it publishes at the same version as the other packages.

### Patch Changes

- Updated dependencies [0285e20]
  - @renderyes/server@0.5.0
