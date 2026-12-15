---
"@renderyes/react": patch
---

Two fixes to updating a view in place. A thread folded through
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
