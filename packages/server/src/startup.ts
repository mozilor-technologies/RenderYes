/**
 * Startup checks: a missing setting stops the process with its name, before
 * the first request, instead of failing one request at a time later.
 *
 * `createViewServer` deliberately does not throw for a provider whose key is
 * unset or a credential whose variable is missing — `describePlanningWiring`
 * reports those, so a running install can say what is wrong. A host that
 * would rather not start at all calls these at boot.
 */

export class MissingSettingsError extends Error {
  constructor(readonly missing: readonly string[]) {
    super(
      missing.length === 1
        ? `Missing setting: ${missing[0]}`
        : `Missing settings: ${missing.join(", ")}`,
    );
    this.name = "MissingSettingsError";
  }
}

type Environment = Readonly<Record<string, string | undefined>>;

function environment(given?: Environment): Environment {
  if (given) return given;
  const candidate = (globalThis as { process?: { env?: Environment } }).process?.env;
  return candidate ?? {};
}

/**
 * The named settings, read from the environment, every one present and
 * non-empty — or a `MissingSettingsError` naming every one that is not, so
 * one restart fixes them all rather than one per restart.
 */
export function requireSettings<Name extends string>(
  names: readonly Name[],
  env?: Environment,
): Record<Name, string> {
  const source = environment(env);
  const values = {} as Record<Name, string>;
  const missing: string[] = [];
  for (const name of names) {
    const value = source[name];
    if (typeof value === "string" && value.trim()) values[name] = value;
    else missing.push(name);
  }
  if (missing.length > 0) throw new MissingSettingsError(missing);
  return values;
}

/** The part of `ViewServerConfig` the startup check reads. */
export interface StartupSettingsSource {
  upstreamCredentials?: Readonly<Record<string, string>>;
  planProviders?: ReadonlyArray<{
    id: string;
    apiKeyEnv?: string;
    fallback?: { apiKeyEnv?: string };
  }>;
  /** Names the host's own code reads from the environment, checked alongside. */
  requireSettings?: readonly string[];
}

/**
 * Every environment variable the configuration names — each upstream
 * credential, each model provider's key, the host's own list — and which of
 * them are unset or empty. Does not throw; `assertStartupSettings` does.
 */
export function checkStartupSettings(
  config: StartupSettingsSource,
  env?: Environment,
): { required: string[]; missing: string[] } {
  const source = environment(env);
  const required = new Set<string>();
  for (const envName of Object.values(config.upstreamCredentials ?? {}))
    required.add(envName);
  for (const provider of config.planProviders ?? []) {
    if (provider.apiKeyEnv) required.add(provider.apiKeyEnv);
    if (provider.fallback?.apiKeyEnv) required.add(provider.fallback.apiKeyEnv);
  }
  for (const name of config.requireSettings ?? []) required.add(name);
  const names = [...required];
  const missing = names.filter((name) => {
    const value = source[name];
    return typeof value !== "string" || !value.trim();
  });
  return { required: names, missing };
}

/** `checkStartupSettings`, throwing a `MissingSettingsError` that names every missing variable. */
export function assertStartupSettings(
  config: StartupSettingsSource,
  env?: Environment,
): void {
  const { missing } = checkStartupSettings(config, env);
  if (missing.length > 0) throw new MissingSettingsError(missing);
}
