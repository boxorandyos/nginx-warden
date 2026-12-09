/**
 * Host flags edited from Fleet → Maintenance.
 * Secrets, ports, paths, NODE_ENV, CONTAINERIZED, and Vite build flags stay out.
 * Portal origins, Keepalived, ACME, and node mode already have their own screens.
 *
 * WARDEN_ALLOW_HOST_UPDATE is tri-state: null follows the product flag (the variable
 * is unset), "1" allows host commands, and "0" plans only.
 * Other keys are absent when the service environment should stand.
 */

export const HOST_FLAG_KEYS = [
  'ENABLE_WEB_SYSTEM_UPDATE',
  'WARDEN_ALLOW_HOST_UPDATE',
  'UPDATE_GIT_REMOTE',
  'UPDATE_GIT_BRANCH',
  'UPDATE_GIT_NO_STASH',
  'NFT_APPLY_DISABLED',
  'ENABLE_CROWDSEC_NGINX_LUA',
  'UPSTREAM_HEALTH_ON_SAVE',
  'SMTP_SECURE',
] as const;

export type HostFlagKey = (typeof HOST_FLAG_KEYS)[number];

/** null is stored only for WARDEN_ALLOW_HOST_UPDATE and means follow the product flag. */
export type HostFlagOverrides = Partial<Record<HostFlagKey, string | null>>;

export type HostFlagEnv = Record<string, string | undefined>;

const LOOSE_BOOL = new Set<HostFlagKey>([
  'ENABLE_WEB_SYSTEM_UPDATE',
  'WARDEN_ALLOW_HOST_UPDATE',
  'UPDATE_GIT_NO_STASH',
  'NFT_APPLY_DISABLED',
]);

const STRICT_BOOL = new Set<HostFlagKey>([
  'ENABLE_CROWDSEC_NGINX_LUA',
  'UPSTREAM_HEALTH_ON_SAVE',
  'SMTP_SECURE',
]);

const GIT_REMOTE = /^[A-Za-z0-9_.-]{1,128}$/;
const GIT_BRANCH_PART = /^[A-Za-z0-9_.-]+$/;

/** Remote names stay a single token. Branch names may contain slashes. */
export function isGitRemoteName(value: string): boolean {
  return GIT_REMOTE.test(value);
}

export function isGitBranchName(value: string): boolean {
  if (value.length < 1 || value.length > 128) return false;
  return value.split('/').every((part) => GIT_BRANCH_PART.test(part) && part !== '.' && part !== '..');
}

const bootSnapshot: Partial<Record<HostFlagKey, string | undefined>> = {};
let bootCaptured = false;

export function isHostFlagKey(key: string): key is HostFlagKey {
  return (HOST_FLAG_KEYS as readonly string[]).includes(key);
}

export function canonicalHostFlagValue(key: HostFlagKey, value: string): string {
  if (LOOSE_BOOL.has(key)) {
    if (value === '1' || value === 'true') return '1';
    if (value === '0' || value === 'false') return '0';
    throw new Error(`${key} must be 1, 0, true, or false`);
  }
  if (STRICT_BOOL.has(key)) {
    if (value === 'true' || value === 'false') return value;
    throw new Error(`${key} must be true or false`);
  }
  if (key === 'UPDATE_GIT_BRANCH') {
    if (!isGitBranchName(value)) {
      throw new Error(`${key} must be a branch name using letters, numbers, dot, underscore, hyphen, or slash`);
    }
    return value;
  }
  if (!isGitRemoteName(value)) {
    throw new Error(`${key} must be a git name using letters, numbers, dot, underscore, or hyphen`);
  }
  return value;
}

function inheritedLoose(boot: string | undefined): '1' | '0' {
  return boot === '1' || boot === 'true' ? '1' : '0';
}

function inheritedStrict(boot: string | undefined): 'true' | 'false' {
  return boot === 'true' ? 'true' : 'false';
}

function inheritedHostMode(boot: string | undefined): 'allow' | 'plan' | 'follow' {
  if (boot === '1' || boot === 'true') return 'allow';
  if (boot === '0' || boot === 'false') return 'plan';
  return 'follow';
}

/**
 * Drop submitted values that match the process environment captured at startup.
 * Those stay unset in hostFlagOverrides so a later environment change still applies.
 * A null WARDEN_ALLOW_HOST_UPDATE is kept only when it forces the variable off a set boot value.
 */
export function explicitHostFlagOverrides(
  submitted: HostFlagOverrides,
  boot: Partial<Record<HostFlagKey, string | undefined>> = {},
): HostFlagOverrides {
  const out: HostFlagOverrides = {};
  for (const key of HOST_FLAG_KEYS) {
    if (!(key in submitted) || submitted[key] === undefined) continue;
    const value = submitted[key];
    if (key === 'WARDEN_ALLOW_HOST_UPDATE') {
      const mode = value === '1' ? 'allow' : value === '0' ? 'plan' : 'follow';
      if (mode === inheritedHostMode(boot[key])) continue;
      out[key] = value ?? null;
      continue;
    }
    if (value == null) continue;
    if (LOOSE_BOOL.has(key)) {
      if (value === inheritedLoose(boot[key])) continue;
      out[key] = value;
      continue;
    }
    if (STRICT_BOOL.has(key)) {
      if (value === inheritedStrict(boot[key])) continue;
      out[key] = value;
      continue;
    }
    if (value === (boot[key] ?? '').trim()) continue;
    out[key] = value;
  }
  return out;
}

function blank(value: unknown): boolean {
  return value === null || (typeof value === 'string' && value.trim() === '');
}

/** Accept an admin save. Unknown keys are rejected. */
export function parseHostFlagOverrides(input: unknown): HostFlagOverrides {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('hostFlagOverrides must be an object');
  }
  const out: HostFlagOverrides = {};
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (!isHostFlagKey(key)) {
      throw new Error(`Unknown host flag ${key.slice(0, 64)}`);
    }
    if (blank(value)) {
      if (key === 'WARDEN_ALLOW_HOST_UPDATE') out[key] = null;
      continue;
    }
    if (typeof value !== 'string') {
      throw new Error(`${key} must be a string`);
    }
    out[key] = canonicalHostFlagValue(key, value.trim());
  }
  return out;
}

/** Drop anything that is not a current allowlist value. Used when reading the database. */
export function coerceStoredOverrides(raw: unknown): HostFlagOverrides {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: HostFlagOverrides = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!isHostFlagKey(key)) continue;
    if (value === null && key === 'WARDEN_ALLOW_HOST_UPDATE') {
      out[key] = null;
      continue;
    }
    if (typeof value !== 'string') continue;
    try {
      out[key] = canonicalHostFlagValue(key, value.trim());
    } catch {
      continue;
    }
  }
  return out;
}

function restoreBoot(
  env: HostFlagEnv,
  key: HostFlagKey,
  boot: Partial<Record<HostFlagKey, string | undefined>>,
): void {
  const original = boot[key];
  if (original === undefined) delete env[key];
  else env[key] = original;
}

/**
 * Write allowlisted overrides onto env. A null WARDEN_ALLOW_HOST_UPDATE unsets it.
 * Keys that are absent go back to the values captured at process start.
 */
export function applyHostFlagOverrides(
  overrides: HostFlagOverrides,
  env: HostFlagEnv,
  boot: Partial<Record<HostFlagKey, string | undefined>> = {},
): void {
  for (const key of HOST_FLAG_KEYS) {
    if (!(key in overrides) || overrides[key] === undefined) {
      restoreBoot(env, key, boot);
      continue;
    }
    const value = overrides[key];
    if (value === null) {
      delete env[key];
      continue;
    }
    env[key] = value;
  }
}

export interface HostFlagsView {
  overrides: HostFlagOverrides;
  boot: Record<HostFlagKey, string | null>;
  effective: Record<HostFlagKey, string | null>;
  containerized: boolean;
}

export function describeHostFlags(
  overrides: HostFlagOverrides,
  boot: Partial<Record<HostFlagKey, string | undefined>>,
  containerizedRaw: string | undefined,
): HostFlagsView {
  const bootOut = {} as Record<HostFlagKey, string | null>;
  const effective = {} as Record<HostFlagKey, string | null>;
  for (const key of HOST_FLAG_KEYS) {
    const started = boot[key] ?? null;
    bootOut[key] = started;
    if (key in overrides && overrides[key] !== undefined) {
      effective[key] = overrides[key] ?? null;
    } else {
      effective[key] = started;
    }
  }
  return {
    overrides,
    boot: bootOut,
    effective,
    containerized: containerizedRaw === 'true',
  };
}

export function captureBootEnv(env: HostFlagEnv = process.env): void {
  if (bootCaptured) return;
  for (const key of HOST_FLAG_KEYS) {
    bootSnapshot[key] = env[key];
  }
  bootCaptured = true;
}

export function bootEnvSnapshot(): Partial<Record<HostFlagKey, string | undefined>> {
  captureBootEnv();
  return { ...bootSnapshot };
}

export function applyProcessHostFlagOverrides(
  overrides: HostFlagOverrides,
  env: HostFlagEnv = process.env,
): void {
  captureBootEnv(env);
  applyHostFlagOverrides(overrides, env, bootSnapshot);
}

export function resetHostFlagBootForTests(): void {
  bootCaptured = false;
  for (const key of HOST_FLAG_KEYS) delete bootSnapshot[key];
}
