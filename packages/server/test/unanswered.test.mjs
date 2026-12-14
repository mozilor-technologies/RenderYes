import assert from "node:assert/strict";
import test from "node:test";
import { explainUnanswered } from "../dist/index.js";

/**
 * Every way a compose can say "no" maps to one code and one sentence naming
 * what would change it. Read from the structured parts of the failure — the
 * kind, the validator's issues, the executor's codes, the classifier's own
 * reason — never from the prose, so a reworded message does not move a code.
 */

test("validation issues name the field and what the catalog would need", () => {
  const filter = explainUnanswered({
    kind: "invalid",
    reason: "x",
    issues: [
      { message: 'Capability "orders.list" does not advertise filter field "region"' },
    ],
  });
  assert.equal(filter.code, "FILTER_NOT_SUPPORTED");
  assert.match(filter.needs, /"region".*supports\.filterFields.*"orders\.list"/);

  const missing = explainUnanswered({
    kind: "invalid",
    reason: "x",
    issues: [{ message: 'Output data type "Order" does not expose field "margin"' }],
  });
  assert.equal(missing.code, "NO_SOURCE_FOR_FIELD");
  assert.match(missing.needs, /"margin"/);

  const value = explainUnanswered({
    kind: "invalid",
    reason: "x",
    issues: [
      {
        message:
          'Value "Pending" is not an allowed value for field "status". Allowed: "open"',
      },
    ],
  });
  assert.equal(value.code, "VALUE_UNKNOWN");

  const aggregate = explainUnanswered({
    kind: "invalid",
    reason: "x",
    issues: [{ message: 'Capability "orders.list" does not advertise aggregate "sum"' }],
  });
  assert.equal(aggregate.code, "AGGREGATE_NOT_SUPPORTED");
});

test("execution outcomes map by code, and a page-bounded empty match is incomplete, not unavailable", () => {
  const denied = explainUnanswered({
    kind: "data-unavailable",
    reason: "x",
    requests: [
      { capabilityId: "orders.list", ok: false, errorCode: "PERMISSION_DENIED" },
    ],
  });
  assert.equal(denied.code, "PERMISSION_DENIED");
  const cut = explainUnanswered({
    kind: "data-unavailable",
    reason: "x",
    requests: [
      { capabilityId: "orders.list", ok: false, errorCode: "TRUNCATED_AGGREGATION" },
    ],
  });
  assert.equal(cut.code, "RESULT_INCOMPLETE");
  const down = explainUnanswered({
    kind: "data-unavailable",
    reason: "x",
    requests: [
      { capabilityId: "orders.list", ok: false, errorCode: "UPSTREAM_UNAVAILABLE" },
    ],
  });
  assert.equal(down.code, "UPSTREAM_UNAVAILABLE");
  const pageBounded = explainUnanswered({
    kind: "data-unavailable",
    reason:
      "No rows matched, but the matching was done here over one page of each collection",
    requests: [{ capabilityId: "orders.list", ok: true }],
  });
  assert.equal(pageBounded.code, "RESULT_INCOMPLETE");
});

test("a classifier's refusal names its own reason; prose is the last resort", () => {
  assert.equal(
    explainUnanswered({
      kind: "unsupported",
      reason: "x",
      classification: { reason: "action-verb" },
    }).code,
    "ACTION_NOT_VIEW",
  );
  assert.equal(
    explainUnanswered({
      kind: "unsupported",
      reason: "x",
      classification: { reason: "personal-data" },
    }).code,
    "PERMISSION_DENIED",
  );
  assert.equal(
    explainUnanswered({
      kind: "unsupported",
      reason: "x",
      classification: { reason: "none" },
    }).code,
    "OUT_OF_SCOPE",
  );
  assert.equal(
    explainUnanswered({
      kind: "unsupported",
      reason: "This site cannot vote on your behalf.",
    }).code,
    "ACTION_NOT_VIEW",
  );
  assert.equal(
    explainUnanswered({ kind: "unsupported", reason: "Not today." }).code,
    "OUT_OF_SCOPE",
  );
  assert.equal(
    explainUnanswered({ kind: "provider-error", reason: "x" }).code,
    "PLANNER_UNAVAILABLE",
  );
  assert.equal(
    explainUnanswered({ kind: "needs-clarification", reason: "x" }).code,
    "NEEDS_ANSWER",
  );
});
