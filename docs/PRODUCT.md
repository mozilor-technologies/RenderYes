# Product principles

This page defines product direction and acceptance criteria. It is not a list
of shipped features. For current behavior, use
[`ARCHITECTURE.md`](ARCHITECTURE.md) and [`API.md`](API.md).

## Mission

Help people turn a complex website into a focused interface for the task they actually came to complete, without requiring the website owner to rebuild the site or the visitor to learn how to prompt an AI system.

## Product sentiment

The product should feel like the website listened—not like a chatbot took over.

The tone is:

- **Empowering:** the visitor explicitly declares their needs.
- **Calm:** the product removes noise and presents a clear working surface.
- **Trustworthy:** factual blocks show their sources and freshness.
- **Respectful:** the website owner's brand, rules, required information, and business flows remain intact.
- **Practical:** AI is used when it creates utility, not as decoration.
- **Reversible:** the visitor can inspect, revise, save, or leave the custom view at any time.

## Participants and responsibilities

### Website owner

The website owner is the customer and runtime sponsor. They control:

- Content and approved data sources
- Available components and actions
- Mandatory disclosures and presentation policies
- Branding and accessibility requirements
- Authentication and authorization
- Model provider, budget, rate limits, and retention
- Analytics and experimentation

### Visitor

The visitor controls:

- Their stated goal
- Relevant preferences and constraints
- Optional content to include, hide, or prioritize
- Sorting, filtering, comparison, and layout preferences
- Whether to save, revise, or discard the view

### RenderYes runtime

The runtime mediates between them. It must not grant a visitor capabilities the publisher has not exposed, and it must not use publisher policy to disguise unsupported claims as personalization.

## Experience principles

### Start from intent, not a blank conversation

Use the current page, site category, and approved capabilities to offer example intents. Ask for one natural-language goal. Avoid prolonged interviews; ask a clarifying question only when its answer would materially change the view.

### Make the canvas primary

Chat is a construction and revision mechanism. After the first request, the composed interface becomes primary. Sorting, filtering, calculators, disclosure expansion, removal, and reordering should be direct UI interactions.

### Show useful progress immediately

Render a stable shell and grounded partial results while slower retrieval or data resolution completes. Never fill latency with fabricated content.

### Explain through provenance, not model theatre

Display source links, freshness, selected constraints, and required disclosures. Do not expose chain-of-thought or anthropomorphize ordinary processing.

### Preserve continuity

Calls to action initially enter existing website flows. The visitor can always return to the original page. A custom view is an enhancement, not a fork of the website.

### Save a living view

Persist the goal, constraints, component configuration, source identifiers, and schema versions. Resolve them against current data when reopened and make material changes visible.

### Show what was understood, and let the visitor correct it

A visitor who pastes "our customers are in Germany, France, California and Texas" must be able to
see what the view was built from. The values a request was narrowed by (a capability argument such
as a platform, or a filter value such as a region) are shown above the view as a short summary the
visitor can edit. A value the visitor named that the site's catalog does not list is shown as
"not found", not dropped silently: the visitor learns that the site has nothing for Texas, rather
than reading three laws as the whole answer.

Editing a value re-runs that one request in ordinary code. It makes no model call, accepts only
values the catalog declares for that input, and can never change an identity or session
parameter, because those are not visitor inputs and never appear in the summary.

### Ask only for what is missing

When the request is clear but a required input is not stated ("how do I install it?" with no
platform), the runtime asks for exactly that input, offering the values the catalog declares, and
fetches nothing until it is answered. Answering is a pick, applied in code without another model
call. This is the "one targeted question" of the technology table below, narrowed to the case
where the answer certainly changes the view.

Decision (November 2026): both features stay inside the product boundary. They are read-only (no
action, purchase or account change), visitor-directed (the visitor states and corrects their own
constraints; nothing is inferred about them), and deterministic after planning (the summary is
derived from the validated plan and the catalog, an edit or an answer is validated against the
capability's input schema and declared values, and neither calls a model). They move no non-goal.
See `ARCHITECTURE.md` under "What was understood" for the contract.

## Friction criteria

### Owner friction

- Initial integration should reuse the host's existing components and data by registering a capability catalog and a UI catalog.
- Assisted registration (drafting catalog entries from the host's code) should lower that setup cost and stay reviewable.
- Useful read-only composition should precede live-data resolvers and actions.
- Model expertise must not be required.
- Costs must be measurable, capped, and degradable.
- Feature removal must leave the existing site functioning normally.

### Visitor friction

- No account, API key, or permission prompt before first value.
- No requirement to write a perfect prompt.
- One request should normally produce a useful first view.
- Suggested intents should be relevant to the current page.
- Normal interface changes should not require another model call.
- Saving should be one action; anonymous local saving comes first.
- Failures should fall back to grounded links or the original website.

### Trust friction

- Claims must be grounded in approved sources.
- Mandatory information cannot be hidden by the planner.
- Unsupported or stale content must be clearly identified.
- Private data follows existing authentication and permissions.
- Sensitive actions require explicit confirmation.
- Visitors should be able to understand why a block is present.

## Technology selection principle

Use the simplest reliable technique for each task:

| Problem                                        | Preferred first approach                                       |
| ---------------------------------------------- | -------------------------------------------------------------- |
| Know the site's data & components              | Host-registered capability + UI catalogs (not a crawler)       |
| Parse visitor intent                           | Small structured-output language model                         |
| Resolve genuine ambiguity                      | More capable model or one targeted question                    |
| Choose data loaders                            | Constrained planner over the capability catalog                |
| Select components & layout                     | Constrained planner over the UI catalog                        |
| Fetch data & apply auth                        | Deterministic host loaders; identity injected from session     |
| Enforce policies                               | Deterministic policy engine                                    |
| Validate output                                | Versioned schema validation                                    |
| Sort, filter, calculate, save                  | Normal application code                                        |
| Find relevant catalog entries (large catalogs) | Embedding retrieval over `purpose` text                        |
| Render UI                                      | Trusted, tested host components                                |
| Draft catalog entries from a host repo (later) | Build-time scan + model-assisted drafting for review           |
| Handle irregular legacy pages (later)          | Constrained extraction; output stays untrusted until validated |

## Initial friction budget

These are product targets, not claims about current implementation:

| Measure                              |                             Target |
| ------------------------------------ | ---------------------------------: |
| Owner installation after preview     |                   Under 15 minutes |
| Visitor input before first view      |                        One request |
| Signup required for first use        |                               None |
| First visible grounded result        |                    Under 2 seconds |
| Initial complete view                | Under 5 seconds for a typical view |
| Model calls for typical initial view |                                One |
| Model calls for sort/filter/remove   |                               Zero |
| Critical factual fabrication         |                     Zero tolerance |

Measure these targets by page type, device, geography, and model route. A global average can hide regressions within those groups.

## Product test

Before accepting a feature, ask:

> Does this make it easier for a website owner to offer the capability, or easier and safer for a visitor to complete their goal?

If the answer is neither, the work is likely infrastructure or AI spectacle with no demonstrated product value.

## Decisions

### Pasted text, prompt length, and values read from a prompt (2026-11-09)

Visitors do not always type a goal. They paste one: a developer's note, a
forwarded email, a support ticket. That text names things the site can use, such
as the visitor's own website address, and things the visitor did not write,
including text written to steer a model.

**Pasted text is untrusted input.** It is the visitor's prompt like any other.
It passes the same guards, it is planned as a goal, and nothing in it is read as
an instruction to the runtime. Quoting a note does not lend it authority, and a
longer prompt gets no exemption from any check a short one passes.

**A longer limit is the site's choice.** The default ceiling stays at 2,000
characters, enforced before any provider is called. A publisher whose visitors
paste longer text can raise it per server (`maxPromptLength`). Every character
is sent to the language model on every planning attempt, so a higher limit is a
higher worst-case bill per compose. That is the publisher's cost, so it is the
publisher's decision, made in configuration and never by the visitor.

**Identifiers are extracted by code, never by the model.** A value the site may
act on, such as a website address carried into a sign-up handover, is read out
of the prompt by deterministic code and validated before anyone sees it. The
model never proposes it, and no model output is ever read as one. The value is
kept narrow: the address's origin only (scheme and host), never a path, query,
credentials, an email address, an IP literal or `localhost`. When a prompt names
more than one site, the code keeps none rather than guess. Extraction is off
until a publisher enables it. The value is re-derived from the prompt rather
than stored, and the runtime never puts it in a URL. A host that carries it in a
handover link carries it on its own, never in a query string beside anything
personal.

### Registered actions: a visitor's press may change state (2026-12-09)

Until this decision the runtime was read-only: a press on a rendered
component reached the host page and stopped there, and every host that wanted
the press to do something built its own route, its own confirmation and its
own audit trail. That is the integration this document always said would come
later, and the bar it set for it.

What changed: a host may now register a **write** in the capability catalog
beside its reads — an `action` with a purpose, a closed input schema, declared
session keys, a policy (`authentication`, `requiredPermissions`, `confirm`) and
its own code behind it. A component declares which of its presses `runs`
which action. The service runs it only from such a press, after checking the
published UI catalog wired that component and name to it, resolving the
visitor's session, validating the input, and — when the policy says so —
answering first with a single-use confirmation the visitor must send back.
Every run, refusal and failure is audited; a host with no audit sink gets no
actions at all. Since 2026-12-10 the code behind an action may also be a
binding to an operation in the host's OpenAPI description, decided in the
same review as the reads — the gate chain is unchanged; only who wrote the
last link differs.

Since 2026-12-11 other server-side code — an agent proposing a change — may
read a published catalog's actions and what the UI catalog wires to each
(`listActions`), so it can show the visitor the right card. That is all it
may do: the card's press, through the same gate, is the only way an action
runs. A host's `allowExecution` may also refuse with its own code and
reason, which the visitor is told instead of "rate limited".

What did not change: the planner never sees an action. The manifest a model
reads carries none, a plan cannot name one, and no prompt can trigger one.
The non-goal below stands as written — nothing here is _automatic_. A write
happens only because the visitor pressed, and confirmed where the owner asked
them to.

## Explicit non-goals

- Arbitrary generated JS/HTML/CSS/React at runtime.
- Automatic form submission, purchase, application, or account modification.
  A visitor's own press on a registered action, confirmed where the policy
  asks, is not automatic — see the decision record above.
- Private user-data ingestion; cross-site autonomous research.
- Replacing the host's CMS, navigation, or search.
- Mandatory visitor accounts (anonymous local save comes first).
- Frozen saved copies of business data (save intent, resolve fresh).
- Crawler/sitemap onboarding (that is a later integration level, not the MVP).
- Perfect support for every website structure.

## Kill / reconsider signals

- Visitors mostly want better _search_, not a composed interface.
- A small model cannot produce good plans over a real catalog (planning is an open research
  problem for this domain, not a routing problem).
- Grounding / mandatory-content guarantees cannot be met consistently.
- Latency prevents the view from beating ordinary navigation.
- Operating cost is not justified by improved outcomes.
- Owners are unwilling to give visitors meaningful control over presentation.

These are learning outcomes. The product is built to reveal them early and cheaply.
