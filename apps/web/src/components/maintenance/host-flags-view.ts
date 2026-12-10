/**
 * Host flags as Maintenance edits them, or the API envelope the Host page
 * used to store in the same React Query cache. Either shape can omit `effective`.
 */

export interface HostFlagBag {
  [key: string]: string | null | undefined;
}

export interface HostFlagsShape {
  overrides: HostFlagBag | null;
  boot: HostFlagBag | null;
  effective: HostFlagBag | null;
  containerized: boolean;
}

export type HostCommandMode = 'follow' | 'allow' | 'plan';

export interface HostFlagForm {
  productUpdate: boolean;
  hostCommands: HostCommandMode;
  gitRemote: string;
  gitBranch: string;
  noStash: boolean;
  nftDisabled: boolean;
  crowdsecLua: boolean;
  upstreamHealth: boolean;
  smtpSecure: boolean;
}

function isBag(value: unknown): value is HostFlagBag {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function shapeFrom(source: Record<string, unknown>): HostFlagsShape | null {
  if (!('effective' in source) && !('boot' in source) && !('overrides' in source) && !('containerized' in source)) {
    return null;
  }
  return {
    overrides: isBag(source.overrides) ? source.overrides : null,
    boot: isBag(source.boot) ? source.boot : null,
    effective: isBag(source.effective) ? source.effective : null,
    containerized: source.containerized === true,
  };
}

/** Accept the flags view or the `{ success, data }` envelope. Missing sections stay null. */
export function unwrapHostFlags(value: unknown): HostFlagsShape | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (('success' in record || 'message' in record) && 'data' in record) {
    if (!record.data || typeof record.data !== 'object' || Array.isArray(record.data)) return null;
    return shapeFrom(record.data as Record<string, unknown>);
  }
  return shapeFrom(record);
}

/**
 * Read one flag. A missing effective, boot, or overrides object yields undefined
 * instead of throwing on ENABLE_WEB_SYSTEM_UPDATE.
 */
export function hostFlag(
  view: HostFlagsShape | null | undefined,
  section: 'effective' | 'boot' | 'overrides',
  key: string,
): string | null | undefined {
  const bag = view?.[section];
  if (!bag) return undefined;
  return bag[key];
}

function looseOn(value: string | null | undefined): boolean {
  return value === '1' || value === 'true';
}

function looseInherited(value: string | null | undefined): '1' | '0' {
  return value === '1' || value === 'true' ? '1' : '0';
}

function strictInherited(value: string | null | undefined): 'true' | 'false' {
  return value === 'true' ? 'true' : 'false';
}

function hostInherited(value: string | null | undefined): HostCommandMode {
  if (value === '1' || value === 'true') return 'allow';
  if (value === '0' || value === 'false') return 'plan';
  return 'follow';
}

export function hostCommandMode(view: HostFlagsShape | null | undefined): HostCommandMode {
  const overrides = view?.overrides ?? {};
  const hasOverride = Object.prototype.hasOwnProperty.call(overrides, 'WARDEN_ALLOW_HOST_UPDATE');
  const value = hasOverride
    ? overrides.WARDEN_ALLOW_HOST_UPDATE
    : hostFlag(view, 'boot', 'WARDEN_ALLOW_HOST_UPDATE');
  if (value === '1' || value === 'true') return 'allow';
  if (value === '0' || value === 'false') return 'plan';
  return 'follow';
}

export function toHostFlagForm(value: unknown): HostFlagForm {
  const view = unwrapHostFlags(value);
  return {
    productUpdate: looseOn(hostFlag(view, 'effective', 'ENABLE_WEB_SYSTEM_UPDATE')),
    hostCommands: hostCommandMode(view),
    gitRemote: hostFlag(view, 'effective', 'UPDATE_GIT_REMOTE') ?? '',
    gitBranch: hostFlag(view, 'effective', 'UPDATE_GIT_BRANCH') ?? '',
    noStash: looseOn(hostFlag(view, 'effective', 'UPDATE_GIT_NO_STASH')),
    nftDisabled: looseOn(hostFlag(view, 'effective', 'NFT_APPLY_DISABLED')),
    crowdsecLua: hostFlag(view, 'effective', 'ENABLE_CROWDSEC_NGINX_LUA') === 'true',
    upstreamHealth: hostFlag(view, 'effective', 'UPSTREAM_HEALTH_ON_SAVE') === 'true',
    smtpSecure: hostFlag(view, 'effective', 'SMTP_SECURE') === 'true',
  };
}

/** Persist a flag only when it differs from the process environment. */
export function overridesFromForm(
  form: HostFlagForm,
  boot: HostFlagBag | null | undefined,
): Record<string, string | null> {
  const started = boot ?? {};
  const out: Record<string, string | null> = {};
  const product = form.productUpdate ? '1' : '0';
  if (product !== looseInherited(started.ENABLE_WEB_SYSTEM_UPDATE)) {
    out.ENABLE_WEB_SYSTEM_UPDATE = product;
  }
  if (form.hostCommands !== hostInherited(started.WARDEN_ALLOW_HOST_UPDATE)) {
    out.WARDEN_ALLOW_HOST_UPDATE =
      form.hostCommands === 'allow' ? '1' : form.hostCommands === 'plan' ? '0' : null;
  }
  const remote = form.gitRemote.trim();
  if (remote && remote !== (started.UPDATE_GIT_REMOTE ?? '').trim()) out.UPDATE_GIT_REMOTE = remote;
  const branch = form.gitBranch.trim();
  if (branch && branch !== (started.UPDATE_GIT_BRANCH ?? '').trim()) out.UPDATE_GIT_BRANCH = branch;
  const noStash = form.noStash ? '1' : '0';
  if (noStash !== looseInherited(started.UPDATE_GIT_NO_STASH)) out.UPDATE_GIT_NO_STASH = noStash;
  const nft = form.nftDisabled ? '1' : '0';
  if (nft !== looseInherited(started.NFT_APPLY_DISABLED)) out.NFT_APPLY_DISABLED = nft;
  const lua = form.crowdsecLua ? 'true' : 'false';
  if (lua !== strictInherited(started.ENABLE_CROWDSEC_NGINX_LUA)) out.ENABLE_CROWDSEC_NGINX_LUA = lua;
  const health = form.upstreamHealth ? 'true' : 'false';
  if (health !== strictInherited(started.UPSTREAM_HEALTH_ON_SAVE)) out.UPSTREAM_HEALTH_ON_SAVE = health;
  const smtp = form.smtpSecure ? 'true' : 'false';
  if (smtp !== strictInherited(started.SMTP_SECURE)) out.SMTP_SECURE = smtp;
  return out;
}
