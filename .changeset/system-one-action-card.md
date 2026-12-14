---
"@renderyes/server": minor
---

System One offers a card instead of a refusal when a prompt's change word
matches an action a surface component is registered to run. "Sign me up" on a
surface with a component whose declared action `runs` a catalog action
described as a sign-up now plans that component alone, with no data request,
and the visitor's press goes through the action gate as any press does,
confirmation included. The match is read from the component's own words (the
action's name, description and `runs` id), never from the prompt alone; a
change word no component is registered for is refused as before, and so is
one on a component that also needs data. Recorded as reason `action-card`.
`actionWordIn` and `findActionCard` are exported beside `guardPrompt`.
