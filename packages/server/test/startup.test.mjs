import assert from "node:assert/strict";
import test from "node:test";
import {
  MissingSettingsError,
  assertStartupSettings,
  checkStartupSettings,
  createViewServer,
  requireSettings,
} from "../dist/index.js";

test("requireSettings returns every named value or names every missing one at once", () => {
  const env = { ADMIN_TOKEN: "t", DATABASE_URL: "postgres://x", EMPTY: "  " };
  assert.deepEqual(requireSettings(["ADMIN_TOKEN", "DATABASE_URL"], env), {
    ADMIN_TOKEN: "t",
    DATABASE_URL: "postgres://x",
  });
  assert.throws(
    () => requireSettings(["ADMIN_TOKEN", "EMPTY", "OPENAI_API_KEY"], env),
    (error) =>
      error instanceof MissingSettingsError &&
      error.message === "Missing settings: EMPTY, OPENAI_API_KEY" &&
      error.missing.length === 2,
  );
});

test("the startup check reads every variable the server configuration names", () => {
  const config = {
    upstreamCredentials: { shop: "SHOP_TOKEN", crm: "CRM_TOKEN" },
    planProviders: [
      { id: "openai", apiKeyEnv: "OPENAI_API_KEY", model: "gpt-test" },
      { id: "s1", url: "http://x", model: "m", fallback: { apiKeyEnv: "FALLBACK_KEY" } },
    ],
    requireSettings: ["ADMIN_TOKEN"],
  };
  const env = { SHOP_TOKEN: "a", OPENAI_API_KEY: "b" };
  assert.deepEqual(checkStartupSettings(config, env), {
    required: [
      "SHOP_TOKEN",
      "CRM_TOKEN",
      "OPENAI_API_KEY",
      "FALLBACK_KEY",
      "ADMIN_TOKEN",
    ],
    missing: ["CRM_TOKEN", "FALLBACK_KEY", "ADMIN_TOKEN"],
  });
  assert.throws(
    () => assertStartupSettings(config, env),
    /Missing settings: CRM_TOKEN, FALLBACK_KEY, ADMIN_TOKEN/,
  );
  assertStartupSettings(config, {
    ...env,
    CRM_TOKEN: "c",
    FALLBACK_KEY: "d",
    ADMIN_TOKEN: "e",
  });

  // The server itself still constructs with a key unset: the check is the
  // host's call at boot, and describePlanningWiring reports the rest.
  const server = createViewServer({
    host: {
      isAuthenticated: () => true,
      hasPermission: () => true,
      getSessionValue: () => undefined,
    },
    resolveSession: () => ({}),
    planProviders: [{ id: "openai", apiKeyEnv: "SURELY_UNSET_KEY", model: "gpt-test" }],
    requireSettings: ["ADMIN_TOKEN"],
  });
  assert.ok(server);
});
