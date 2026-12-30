# @renderyes/generate

## 0.8.0

### Patch Changes

- Updated dependencies [3c92d5f]
  - @renderyes/server@0.8.0
  - @renderyes/capability-catalog@0.8.0
  - @renderyes/react@0.8.0
  - @renderyes/site-sdk@0.8.0

## 0.7.0

### Patch Changes

- c9c5d7d: zod is now 4.6.6, which fixes a high-severity advisory: a crafted input could exhaust memory while being parsed. `@renderyes/server` parses request bodies with zod, so a request could reach it. `@renderyes/react` stays on zod 3.25.76, which A2UI requires and which has no patched release.
- Updated dependencies [c9c5d7d]
  - @renderyes/capability-catalog@0.7.0
  - @renderyes/server@0.7.0
  - @renderyes/site-sdk@0.7.0
  - @renderyes/react@0.7.0

## 0.6.0

### Patch Changes

- Updated dependencies [1e5f4ab]
- Updated dependencies [b149098]
- Updated dependencies [b9bf160]
  - @renderyes/server@0.6.0
  - @renderyes/capability-catalog@0.6.0
  - @renderyes/site-sdk@0.6.0
  - @renderyes/react@0.6.0

## 0.5.0

### Patch Changes

- Updated dependencies [0285e20]
- Updated dependencies [b470b66]
  - @renderyes/capability-catalog@0.5.0
  - @renderyes/server@0.5.0
  - @renderyes/react@0.5.0
  - @renderyes/site-sdk@0.5.0

## 0.4.1

### Patch Changes

- Updated dependencies [2e66c52]
  - @renderyes/react@0.4.1
  - @renderyes/server@0.4.1
  - @renderyes/capability-catalog@0.4.1
  - @renderyes/site-sdk@0.4.1

## 0.4.0

### Patch Changes

- Updated dependencies [2d865a4]
- Updated dependencies [1daccca]
- Updated dependencies [3a394e1]
- Updated dependencies [3a394e1]
- Updated dependencies [46291e3]
- Updated dependencies [a8ffcce]
- Updated dependencies [55aa912]
- Updated dependencies [dc6fcae]
  - @renderyes/react@0.4.0
  - @renderyes/server@0.4.0
  - @renderyes/capability-catalog@0.4.0
  - @renderyes/site-sdk@0.4.0

## 0.3.0

### Patch Changes

- Updated dependencies [d881ac9]
- Updated dependencies [d881ac9]
- Updated dependencies [d881ac9]
- Updated dependencies [d881ac9]
- Updated dependencies [394855b]
- Updated dependencies [1f24415]
- Updated dependencies [25589c0]
  - @renderyes/capability-catalog@0.3.0
  - @renderyes/server@0.3.0
  - @renderyes/react@0.3.0
  - @renderyes/site-sdk@0.3.0

## 0.2.0

### Patch Changes

- Updated dependencies [e653d9a]
- Updated dependencies [aafe0bb]
- Updated dependencies [e653d9a]
- Updated dependencies [2a1700d]
  - @renderyes/react@0.2.0
  - @renderyes/server@0.2.0
  - @renderyes/site-sdk@0.2.0
  - @renderyes/capability-catalog@0.2.0

## 0.1.1

### Patch Changes

- First release published through npm trusted publishing. Every tarball now
  carries provenance linking it to the commit and workflow run that built it;
  0.1.0 was published by hand and cannot. No functional change to any package —
  the catalog-review serve script's comments were rewritten, nothing else under
  `packages/` or `apps/` moved.
- Updated dependencies
  - @renderyes/capability-catalog@0.1.1
  - @renderyes/react@0.1.1
  - @renderyes/server@0.1.1
  - @renderyes/site-sdk@0.1.1
