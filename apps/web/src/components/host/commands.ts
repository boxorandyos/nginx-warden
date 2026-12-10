/** Display strings for confirm dialogs. They match the argv built in host-panel-plan.ts. */

export const PACKAGE_NAME = /^[a-z0-9][a-z0-9+.-]{1,127}$/;
const IFACE_NAME = /^[a-zA-Z0-9._@:-]+$/;
const DISK_PATH = /^\/dev\/(sd[a-z]|vd[a-z]|xvd[a-z]|nvme[0-9]+n[0-9]+)$/;
const PARTITION_NUMBER = /^[0-9]{1,3}$/;
export const UNIT_NAME = /^[A-Za-z0-9][A-Za-z0-9:_.@-]{0,200}\.service$/;

export const PROTECTED_STOP_UNITS = new Set([
  'nginx-warden-backend.service',
  'nginx-warden-frontend.service',
  'nginx-warden-postgres.service',
  'docker.service',
  'containerd.service',
]);

const APT_YES = 'apt-get -y -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold';

export const APT_UPDATE_COMMAND = 'apt-get update';
export const APT_CLEAN_COMMAND = 'apt-get clean';
export const FULL_UPGRADE_COMMAND = `${APT_UPDATE_COMMAND}\n${APT_YES} full-upgrade`;

const UPGRADE_RUN_ID = /^nginx-warden-full-upgrade-\d+$/;

/** Matches upgradeLogOutcome in host-panel-plan.ts. A done line is success. A failed line carries the exit code. */
export function upgradeLogOutcome(content: string, runId: string): { state: 'running' | 'done' | 'failed'; exitCode: number | null } {
  if (!UPGRADE_RUN_ID.test(runId)) return { state: 'running', exitCode: null };
  const doneAt = content.lastIndexOf(`=== done ${runId} ===`);
  const pattern = new RegExp(`=== failed ${runId} (\\d+) ===`, 'g');
  let failedAt = -1;
  let exitCode: number | null = null;
  for (const match of content.matchAll(pattern)) {
    if (match.index == null) continue;
    failedAt = match.index;
    exitCode = Number(match[1]);
  }
  if (failedAt < 0 && doneAt < 0) return { state: 'running', exitCode: null };
  if (failedAt > doneAt) return { state: 'failed', exitCode };
  return { state: 'done', exitCode: null };
}

export function packageCommand(action: 'install' | 'remove', name: string): string {
  return `${APT_YES} ${action} ${name}`;
}

export function holdCommand(action: 'hold' | 'unhold', name: string): string {
  return `apt-mark ${action} ${name}`;
}

export function addressCommand(action: 'add' | 'del', name: string, cidr: string): string {
  return `ip addr ${action} ${cidr} dev ${name}`;
}

export function routeCommand(action: 'add' | 'del', destination: string, via: string, dev?: string): string {
  const base = `ip route ${action} ${destination} via ${via}`;
  return dev ? `${base} dev ${dev}` : base;
}

export function growCommand(disk: string, partition: string): string {
  return `growpart ${disk} ${partition}`;
}

export function serviceCommand(action: 'start' | 'stop' | 'restart', unit: string): string {
  return `systemctl ${action} ${unit}`;
}

export function powerCommand(action: 'reboot' | 'poweroff'): string {
  return `systemd-run --no-block systemctl ${action}`;
}

/** Matches planPower when the host-update gate is closed. */
export function plannedPowerCommand(action: 'reboot' | 'poweroff'): string {
  return `planned: systemd-run --no-block systemctl ${action} (set WARDEN_ALLOW_HOST_UPDATE=1 to run it)`;
}

function isIpv4(addr: string): boolean {
  const parts = addr.split('.');
  if (parts.length !== 4) return false;
  return parts.every((part) => /^\d{1,3}$/.test(part) && !(part.length > 1 && part.startsWith('0')) && Number(part) <= 255);
}

export function isCidr(value: string): boolean {
  if (!value || /\s/.test(value)) return false;
  const slash = value.indexOf('/');
  if (slash <= 0) return false;
  const addr = value.slice(0, slash);
  const prefix = value.slice(slash + 1);
  if (!/^\d{1,3}$/.test(prefix)) return false;
  return isIpv4(addr) && Number(prefix) <= 32;
}

export function isIp(value: string): boolean {
  return isIpv4(value);
}

export function isIface(name: string): boolean {
  return IFACE_NAME.test(name) && name !== 'lo';
}

export function isDisk(disk: string): boolean {
  return DISK_PATH.test(disk);
}

export function isPartition(partition: string): boolean {
  return PARTITION_NUMBER.test(partition);
}

export function isPowerControl(unit: string): boolean {
  const base = unit.replace(/\.service$/, '');
  return /^(reboot|shutdown|poweroff|halt)/.test(base);
}

export function hostCommandsWillRun(
  effective: Record<string, string | null | undefined> | null | undefined,
): boolean | null {
  if (!effective) return null;
  const host = effective.WARDEN_ALLOW_HOST_UPDATE;
  const product = effective.ENABLE_WEB_SYSTEM_UPDATE;
  if (host === '1' || host === 'true') return true;
  if (host === '0' || host === 'false') return false;
  return product === '1' || product === 'true';
}
