---
"@renderyes/react": minor
---

`ViewThread` renders a thread of cards, one composed view per turn, fed from
outside: for an agent's conversation. A card is `{ id, surfaceId, messages,
pinned?, replaces? }`. A card re-sent with a known id, or one whose
`replaces` names an id a slot ever held, updates that slot in place and keeps
its React key, so a revised view's panels keep their state; an unknown
reference is added at the end; pinned cards sit above the turns.
`useViewThread`, `placeCard`, `threadEntries` and `applyThreadEvent` (folds a
stream, placing each `CARD` and ignoring the rest) expose the same rules for
a host's own layout. `onAction` reports each press after the service or the
host page handled it, with the card it came from and its status.
