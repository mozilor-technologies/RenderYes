# @renderyes/catalog-review

## 0.8.0

No changes in this release.

## 0.7.0

No changes in this release.

## 0.6.0

### Minor Changes

- b9bf160: The OpenAPI review can decide what a model may read, so an owner no longer
  edits the compiled catalog by hand. A decision may carry `sensitiveFields`
  (approved output fields a model must never be sent) and
  `policy.modelReadable`, which the importer used to drop; both are optional, so
  an existing decisions file compiles to the same catalog as before. The
  inventory marks fields whose name or format looks personal or secret with
  `suggestSensitive` (`looksSensitiveField` is exported), and compiling a
  model-readable operation that leaves one unmarked adds a warning. In the review
  app each operation has a "Let the AI read this data" switch, off by default,
  and a "Sensitive" checkbox per approved field, ticked to begin with for the
  suggested ones.

## 0.5.0

No changes in this release.

## 0.4.1

No changes in this release.

## 0.4.0

No changes in this release.

## 0.3.0

No changes in this release.

## 0.2.0

No changes in this release.

## 0.1.1

### Patch Changes

- First release published through npm trusted publishing. Every tarball now
  carries provenance linking it to the commit and workflow run that built it;
  0.1.0 was published by hand and cannot. No functional change to any package —
  the catalog-review serve script's comments were rewritten, nothing else under
  `packages/` or `apps/` moved.
