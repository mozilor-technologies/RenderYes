---
"@renderyes/capability-catalog": minor
"@renderyes/catalog-review": minor
---

The OpenAPI review can decide what a model may read, so an owner no longer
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
