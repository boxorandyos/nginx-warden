import { HOST_UPDATE_HINT, hostUpdateAllowed, webSystemUpdateEnabled } from './maintenance';

/** Tail cap matches the product update log. */
export const HOST_OUTPUT_MAX_BYTES = 120_000;

export const HOST_UPGRADE_LOG = '/var/log/nginx-warden-host-upgrade.log';
export const APT_HISTORY_LOG = '/var/log/apt/history.log';
export const APT_HISTORY_LOG_GZ = '/var/log/apt/history.log.1.gz';

export const APT_SIMULATE_ARGV = ['apt-get', '-s', '-o', 'Debug::NoLocking=true', 'upgrade'] as const;
export const IP_ROUTE_ARGV = ['ip', '-json', 'route'] as const;
export const IP_ROUTE6_ARGV = ['ip', '-json', '-6', 'route'] as const;
export const LSBLK_ARGV = ['lsblk', '-J', '-b', '-o', 'NAME,SIZE,TYPE,FSTYPE,MOUNTPOINTS'] as const;
export const APT_UPDATE_ARGV = ['apt-get', 'update'] as const;
export const APT_CLEAN_ARGV = ['apt-get', 'clean'] as const;
export const APT_HOLD_LIST_ARGV = ['apt-mark', 'showhold'] as const;
export const SYSTEMCTL_LIST_ARGV = [
  'systemctl',
  'list-units',
  '--type=service',
  '--state=running,failed',
  '--no-pager',
  '--plain',
  '--no-legend',
] as const;
const SYSTEMCTL_SHOW_PREFIX = [
  'systemctl',
  'show',
  '--property=Id,Description,ActiveEnterTimestamp',
  '--no-pager',
] as const;

export const FULL_UPGRADE_ARGVS = [
  ['apt-get', 'update'],
  ['apt-get', '-y', '-o', 'Dpkg::Options::=--force-confdef', '-o', 'Dpkg::Options::=--force-confold', 'full-upgrade'],
] as const;

const PACKAGE_NAME = /^[a-z0-9][a-z0-9+.-]{1,127}$/;
const IFACE_NAME = /^[a-zA-Z0-9._@:-]+$/;
const DISK_NAME = /^\/dev\/(sd[a-z]|vd[a-z]|xvd[a-z]|nvme[0-9]+n[0-9]+)$/;
const PARTITION_NUMBER = /^[0-9]{1,3}$/;
const UNIT_NAME = /^[A-Za-z0-9][A-Za-z0-9:_.@-]{0,200}\.service$/;

/**
 * systemctl show with no unit names prints manager properties.
 * Pass the names list-units already returned. An empty list means skip show.
 */
export function systemctlShowArgv(units: readonly string[]): string[] | null {
  const names: string[] = [];
  for (const unit of units) {
    if (!UNIT_NAME.test(unit) || names.includes(unit)) continue;
    names.push(unit);
  }
  if (names.length === 0) return null;
  return [...SYSTEMCTL_SHOW_PREFIX, ...names];
}

const ENGINE_PACKAGES = new Set(['docker.io', 'docker-ce', 'docker-ce-cli', 'containerd', 'containerd.io']);

export const PROTECTED_STOP_UNITS = new Set([
  'nginx-warden-backend.service',
  'nginx-warden-frontend.service',
  'nginx-warden-postgres.service',
  'docker.service',
  'containerd.service',
]);

export interface HostArgvPlan {
  command: string;
  executed: boolean;
  output: string;
  argv: string[][];
  logFile?: string;
}

export interface HostCommandResult {
  command: string;
  executed: boolean;
  output: string;
  logFile?: string;
  /** True when systemd-run has queued the unit and apt has not finished. */
  scheduled?: boolean;
  runId?: string;
}

const UPGRADE_RUN_ID = /^nginx-warden-full-upgrade-\d+$/;

export function upgradeRunMarker(runId: string, kind: 'start' | 'done'): string {
  if (!UPGRADE_RUN_ID.test(runId)) {
    throw new Error('upgrade run id is invalid');
  }
  return `=== ${kind} ${runId} ===`;
}

/** Written only when apt exits non-zero. The done line stays success-only. */
export function upgradeFailureMarker(runId: string, exitCode: number): string {
  if (!UPGRADE_RUN_ID.test(runId)) {
    throw new Error('upgrade run id is invalid');
  }
  if (!Number.isInteger(exitCode) || exitCode < 1 || exitCode > 255) {
    throw new Error('upgrade exit code is invalid');
  }
  return `=== failed ${runId} ${exitCode} ===`;
}

export interface UpgradeLogOutcome {
  state: 'running' | 'done' | 'failed';
  exitCode: number | null;
}

/** The later of this run's done line and failure line wins. Another run's markers do not. */
export function upgradeLogOutcome(content: string, runId: string): UpgradeLogOutcome {
  const doneAt = content.lastIndexOf(upgradeRunMarker(runId, 'done'));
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

/** True only when this run's done line is the latest end marker. A failure line does not count. */
export function upgradeLogFinished(content: string, runId: string): boolean {
  return upgradeLogOutcome(content, runId).state === 'done';
}

export function scheduledUpgradeResult(plan: HostArgvPlan, runId: string): HostCommandResult {
  upgradeRunMarker(runId, 'start');
  return {
    command: plan.command,
    executed: false,
    scheduled: true,
    output: `Full upgrade scheduled.\nProgress is written to: ${HOST_UPGRADE_LOG}`,
    logFile: HOST_UPGRADE_LOG,
    runId,
  };
}

export function currentHostUpdateAllowed(
  product: string | undefined = process.env.ENABLE_WEB_SYSTEM_UPDATE,
  host: string | undefined = process.env.WARDEN_ALLOW_HOST_UPDATE,
): boolean {
  return hostUpdateAllowed(webSystemUpdateEnabled(product), host);
}

export function commandFromArgv(argvs: readonly (readonly string[])[]): string {
  return argvs.map((argv) => argv.join(' ')).join('\n');
}

export function trimHostOutput(text: string): string {
  const buf = Buffer.from(text);
  if (buf.length <= HOST_OUTPUT_MAX_BYTES) return text;
  return `…(truncated, showing last ${HOST_OUTPUT_MAX_BYTES} bytes)\n${buf.subarray(buf.length - HOST_OUTPUT_MAX_BYTES).toString('utf8')}`;
}

function planArgv(argvs: readonly (readonly string[])[], allow: boolean, logFile?: string): HostArgvPlan {
  const command = commandFromArgv(argvs);
  const argv = argvs.map((entry) => [...entry]);
  if (!allow) {
    return {
      command,
      executed: false,
      output: `planned: ${command} (${HOST_UPDATE_HINT})`,
      argv,
    };
  }
  return { command, executed: true, output: '', argv, ...(logFile ? { logFile } : {}) };
}

export async function applyHostPlan(
  plan: HostArgvPlan,
  run: (argv: string[]) => Promise<string>,
): Promise<HostCommandResult> {
  if (!plan.executed) {
    return { command: plan.command, executed: false, output: plan.output };
  }
  const parts: string[] = [];
  for (const argv of plan.argv) {
    parts.push(await run(argv));
  }
  return { command: plan.command, executed: true, output: trimHostOutput(parts.filter(Boolean).join('\n')), logFile: plan.logFile };
}

export function assertPackageName(name: unknown): string {
  if (typeof name !== 'string' || !PACKAGE_NAME.test(name)) {
    throw new Error('package name is invalid');
  }
  return name;
}

export function planAptUpdate(): HostArgvPlan {
  return planArgv([APT_UPDATE_ARGV], true);
}

export function planAptClean(): HostArgvPlan {
  return planArgv([APT_CLEAN_ARGV], true);
}

export function planPackageAction(action: unknown, name: unknown, allow: boolean): HostArgvPlan {
  if (action !== 'install' && action !== 'remove') {
    throw new Error('action must be install or remove');
  }
  const pkg = assertPackageName(name);
  if (action === 'remove' && ENGINE_PACKAGES.has(pkg)) {
    throw new Error(`refusing to remove ${pkg}`);
  }
  return planArgv(
    [['apt-get', '-y', '-o', 'Dpkg::Options::=--force-confdef', '-o', 'Dpkg::Options::=--force-confold', action, pkg]],
    allow,
  );
}

export function planHold(action: unknown, name: unknown, allow: boolean): HostArgvPlan {
  if (action !== 'hold' && action !== 'unhold') {
    throw new Error('action must be hold or unhold');
  }
  const pkg = assertPackageName(name);
  return planArgv([['apt-mark', action, pkg]], allow);
}

export function planFullUpgrade(allow: boolean): HostArgvPlan {
  return planArgv(FULL_UPGRADE_ARGVS, allow, HOST_UPGRADE_LOG);
}

function isIpv4(addr: string): boolean {
  const parts = addr.split('.');
  if (parts.length !== 4) return false;
  return parts.every((part) => {
    if (!/^\d{1,3}$/.test(part)) return false;
    if (part.length > 1 && part.startsWith('0')) return false;
    const n = Number(part);
    return n >= 0 && n <= 255;
  });
}

function isIpv6(addr: string): boolean {
  if (!addr || addr.includes(':::')) return false;
  if (!/^[0-9A-Fa-f:]+$/.test(addr)) return false;
  const halves = addr.split('::');
  if (halves.length > 2) return false;
  const groupsOf = (side: string) => (side === '' ? [] : side.split(':'));
  const valid = (side: string) => groupsOf(side).every((group) => group.length >= 1 && group.length <= 4);
  if (!valid(halves[0]) || (halves.length === 2 && !valid(halves[1]))) return false;
  const count = groupsOf(halves[0]).length + (halves.length === 2 ? groupsOf(halves[1]).length : 0);
  if (halves.length === 1) return count === 8;
  return count < 8;
}

export function isIp(value: string): boolean {
  return isIpv4(value) || isIpv6(value);
}

export function isCidr(value: string): boolean {
  if (!value || /\s/.test(value)) return false;
  const slash = value.indexOf('/');
  if (slash <= 0 || slash !== value.lastIndexOf('/')) return false;
  const addr = value.slice(0, slash);
  const prefixRaw = value.slice(slash + 1);
  if (!/^\d{1,3}$/.test(prefixRaw)) return false;
  const prefix = Number(prefixRaw);
  if (isIpv4(addr)) return prefix >= 0 && prefix <= 32;
  if (isIpv6(addr)) return prefix >= 0 && prefix <= 128;
  return false;
}

function assertIface(name: unknown, ifaces: readonly string[]): string {
  if (typeof name !== 'string' || !IFACE_NAME.test(name) || name === 'lo' || !ifaces.includes(name)) {
    throw new Error('interface name is invalid');
  }
  return name;
}

export function planInterface(
  action: unknown,
  name: unknown,
  cidr: unknown,
  ifaces: readonly string[],
  allow: boolean,
): HostArgvPlan {
  if (action !== 'add' && action !== 'del') {
    throw new Error('action must be add or del');
  }
  const iface = assertIface(name, ifaces);
  if (typeof cidr !== 'string' || !isCidr(cidr)) {
    throw new Error('cidr is invalid');
  }
  return planArgv([['ip', 'addr', action, cidr, 'dev', iface]], allow);
}

export function planRoute(
  action: unknown,
  destination: unknown,
  via: unknown,
  dev: unknown,
  ifaces: readonly string[],
  allow: boolean,
): HostArgvPlan {
  if (action !== 'add' && action !== 'del') {
    throw new Error('action must be add or del');
  }
  const destOk = destination === 'default' || (typeof destination === 'string' && isCidr(destination));
  if (!destOk) {
    throw new Error('destination is invalid');
  }
  if (typeof via !== 'string' || !isIp(via)) {
    throw new Error('via is invalid');
  }
  const argv = ['ip', 'route', action, destination as string, 'via', via];
  if (dev !== undefined && dev !== null && dev !== '') {
    argv.push('dev', assertIface(dev, ifaces));
  }
  return planArgv([argv], allow);
}

/** Reject disk commands this page does not offer. */
export function assertDiskCommandAllowed(command: string): void {
  if (
    /nginx-warden-postgres(?:-\d+)?-data/.test(command) ||
    /postgres_data/.test(command) ||
    /docker\s+volume\s+(rm|prune)/.test(command) ||
    (/docker\s+rm\b/.test(command) && command.includes('nginx-warden-postgres'))
  ) {
    throw new Error('refusing to touch a Postgres volume');
  }
  if (/\bparted\b[\s\S]*\brm\b/.test(command) || /\bmkfs(\.\w+)?\b/.test(command) || /\bwipefs\b/.test(command) || /(^|\s)dd(\s|$)/.test(command)) {
    throw new Error('refusing disk delete, shrink, format, or wipe');
  }
}

export function planPartition(disk: unknown, partition: unknown, allow: boolean, action?: unknown): HostArgvPlan {
  if (action !== undefined && action !== 'grow') {
    throw new Error('partition action must be grow');
  }
  if (typeof disk !== 'string' || !DISK_NAME.test(disk)) {
    throw new Error('disk is invalid');
  }
  const part = typeof partition === 'number' ? String(partition) : partition;
  if (typeof part !== 'string' || !PARTITION_NUMBER.test(part)) {
    throw new Error('partition is invalid');
  }
  const argv = ['growpart', disk, part];
  assertDiskCommandAllowed(commandFromArgv([argv]));
  return planArgv([argv], allow);
}

function isPowerControl(unit: string): boolean {
  const base = unit.replace(/\.service$/, '');
  return /^(reboot|shutdown|poweroff|halt)/.test(base) || /(?:^|[-@.])(reboot|shutdown|poweroff|halt)(?:$|[-@.])/.test(base);
}

export function planService(action: unknown, unit: unknown, allow: boolean): HostArgvPlan {
  if (action !== 'start' && action !== 'stop' && action !== 'restart') {
    throw new Error('action must be start, stop, or restart');
  }
  if (typeof unit !== 'string' || !UNIT_NAME.test(unit)) {
    throw new Error('unit name is invalid');
  }
  if (isPowerControl(unit)) {
    throw new Error('refusing reboot or shutdown');
  }
  if ((action === 'stop' || action === 'restart') && PROTECTED_STOP_UNITS.has(unit)) {
    throw new Error(`refusing to ${action} ${unit}`);
  }
  return planArgv([['systemctl', action, unit]], allow);
}

/**
 * Queue reboot or poweroff and return before the host stops.
 * systemd-run --no-block execs systemctl directly. No shell.
 * A closed gate returns the command and does not spawn.
 */
export function planPower(action: unknown, allow: boolean): HostArgvPlan {
  if (action !== 'reboot' && action !== 'poweroff') {
    throw new Error('action must be reboot or poweroff');
  }
  return planArgv([['systemd-run', '--no-block', 'systemctl', action]], allow);
}

export interface AptPending {
  name: string;
  installed: string;
  candidate: string;
}

export function parseAptPending(text: string): AptPending[] {
  const rows: AptPending[] = [];
  for (const line of text.split('\n')) {
    const match = /^Inst\s+(\S+)(?:\s+\[([^\]]*)\])?\s+\(([^)\s]+)/.exec(line.trim());
    if (!match) continue;
    rows.push({ name: match[1], installed: match[2] ?? '', candidate: match[3] });
  }
  return rows;
}

export function parseAptHolds(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => PACKAGE_NAME.test(line));
}

export interface AptHistoryRecord {
  startDate: string;
  commandline: string;
  install: string;
  upgrade: string;
  remove: string;
}

export function parseAptHistory(text: string, limit = 30): AptHistoryRecord[] {
  const records: AptHistoryRecord[] = [];
  for (const chunk of text.split(/\n(?=Start-Date:)/)) {
    if (!chunk.includes('Start-Date:')) continue;
    const field = (key: string) => {
      const match = new RegExp(`^${key}:\\s*(.*)$`, 'm').exec(chunk);
      return match ? match[1].trim() : '';
    };
    records.push({
      startDate: field('Start-Date'),
      commandline: field('Commandline'),
      install: field('Install'),
      upgrade: field('Upgrade'),
      remove: field('Remove'),
    });
  }
  return records
    .sort((a, b) => (a.startDate < b.startDate ? 1 : a.startDate > b.startDate ? -1 : 0))
    .slice(0, limit);
}

export interface HostAddress {
  family: string;
  local: string;
  prefixlen: number | null;
  scope: string;
}

export interface HostInterface {
  name: string;
  operstate: string;
  mtu: number | null;
  mac: string;
  flags: string[];
  addresses: HostAddress[];
}

export interface HostRoute {
  destination: string;
  via: string;
  dev: string;
  protocol: string;
}

export function parseIpLink(text: string): HostInterface[] {
  const parsed = JSON.parse(text) as unknown;
  if (!Array.isArray(parsed)) return [];
  return parsed.map((row) => {
    const item = row as Record<string, unknown>;
    const flags = Array.isArray(item.flags) ? item.flags.map(String) : typeof item.flags === 'string' ? item.flags.split(',') : [];
    return {
      name: String(item.ifname ?? ''),
      operstate: String(item.operstate ?? ''),
      mtu: typeof item.mtu === 'number' ? item.mtu : null,
      mac: String(item.address ?? ''),
      flags,
      addresses: [],
    };
  }).filter((row) => row.name);
}

export function mergeIpAddresses(interfaces: HostInterface[], addrText: string): HostInterface[] {
  const parsed = JSON.parse(addrText) as unknown;
  const byName = new Map(interfaces.map((row) => [row.name, { ...row, addresses: [...row.addresses] }]));
  if (!Array.isArray(parsed)) return [...byName.values()];
  for (const row of parsed) {
    const item = row as Record<string, unknown>;
    const name = String(item.ifname ?? '');
    if (!name) continue;
    const current = byName.get(name) ?? { name, operstate: '', mtu: null, mac: '', flags: [], addresses: [] };
    const info = Array.isArray(item.addr_info) ? item.addr_info : [];
    current.addresses = info.map((entry) => {
      const addr = entry as Record<string, unknown>;
      return {
        family: String(addr.family ?? ''),
        local: String(addr.local ?? ''),
        prefixlen: typeof addr.prefixlen === 'number' ? addr.prefixlen : null,
        scope: String(addr.scope ?? ''),
      };
    }).filter((addr) => addr.local);
    byName.set(name, current);
  }
  return [...byName.values()];
}

export function parseIpRoutes(text: string): HostRoute[] {
  const parsed = JSON.parse(text) as unknown;
  if (!Array.isArray(parsed)) return [];
  return parsed.map((row) => {
    const item = row as Record<string, unknown>;
    const destination = item.dst != null ? String(item.dst) : item.gateway ? 'default' : '';
    return {
      destination,
      via: item.gateway != null ? String(item.gateway) : '',
      dev: item.dev != null ? String(item.dev) : '',
      protocol: item.protocol != null ? String(item.protocol) : '',
    };
  }).filter((row) => row.destination || row.via);
}

export function parseIpRoutesCombined(ipv4Text: string, ipv6Text: string): HostRoute[] {
  return [...parseIpRoutes(ipv4Text), ...parseIpRoutes(ipv6Text)];
}

export interface ResolvConf {
  nameservers: string[];
  search: string[];
  options: string[];
}

export function parseResolvConf(text: string): ResolvConf {
  const nameservers: string[] = [];
  const search: string[] = [];
  const options: string[] = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const [key, ...rest] = trimmed.split(/\s+/);
    if (key === 'nameserver') nameservers.push(...rest);
    else if (key === 'search') search.push(...rest);
    else if (key === 'options') options.push(...rest);
  }
  return { nameservers, search, options };
}

export interface MountRow {
  filesystem: string;
  mount: string;
  size: number;
  used: number;
  available: number;
  percent: string;
  inodes: number | null;
  inodesUsed: number | null;
  inodesFree: number | null;
  inodePercent: string | null;
}

function parseDfTable(text: string): Array<{ filesystem: string; mount: string; a: string; b: string; c: string; percent: string }> {
  const rows = [];
  for (const line of text.split('\n').slice(1)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 6) continue;
    const [filesystem, a, b, c, percent, ...mountParts] = parts;
    rows.push({ filesystem, mount: mountParts.join(' '), a, b, c, percent });
  }
  return rows;
}

export function parseDiskUse(bytesText: string, inodeText: string): MountRow[] {
  const inodes = new Map(parseDfTable(inodeText).map((row) => [row.mount, row]));
  return parseDfTable(bytesText).map((row) => {
    const inode = inodes.get(row.mount);
    return {
      filesystem: row.filesystem,
      mount: row.mount,
      size: Number(row.a) || 0,
      used: Number(row.b) || 0,
      available: Number(row.c) || 0,
      percent: row.percent,
      inodes: inode ? Number(inode.a) || 0 : null,
      inodesUsed: inode ? Number(inode.b) || 0 : null,
      inodesFree: inode ? Number(inode.c) || 0 : null,
      inodePercent: inode ? inode.percent : null,
    };
  });
}

export interface BlockDevice {
  name: string;
  size: number | null;
  type: string;
  fstype: string | null;
  mountpoint: string | null;
  children: BlockDevice[];
}

function firstMountpoint(node: Record<string, unknown>): string | null {
  if (typeof node.mountpoint === 'string' && node.mountpoint) return node.mountpoint;
  if (!Array.isArray(node.mountpoints)) return null;
  for (const entry of node.mountpoints) {
    if (typeof entry === 'string' && entry) return entry;
  }
  return null;
}

function mapBlockDevice(node: Record<string, unknown>): BlockDevice {
  const children = Array.isArray(node.children) ? node.children.map((child) => mapBlockDevice(child as Record<string, unknown>)) : [];
  const size = typeof node.size === 'number' ? node.size : typeof node.size === 'string' ? Number(node.size) : null;
  return {
    name: String(node.name ?? ''),
    size: Number.isFinite(size) ? size : null,
    type: String(node.type ?? ''),
    fstype: node.fstype ? String(node.fstype) : null,
    mountpoint: firstMountpoint(node),
    children,
  };
}

export function parseLsblk(text: string): BlockDevice[] {
  const parsed = JSON.parse(text) as { blockdevices?: unknown };
  if (!parsed || !Array.isArray(parsed.blockdevices)) return [];
  return parsed.blockdevices.map((device) => mapBlockDevice(device as Record<string, unknown>));
}

export interface ServiceRow {
  unit: string;
  load: string;
  active: string;
  sub: string;
  description: string;
  since: string;
}

export function parseSystemctlUnits(text: string): ServiceRow[] {
  const rows: ServiceRow[] = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 4) continue;
    const [unit, load, active, sub, ...desc] = parts;
    if (!unit.endsWith('.service')) continue;
    rows.push({ unit, load, active, sub, description: desc.join(' '), since: '' });
  }
  return rows;
}

export interface ServiceDetail {
  unit: string;
  description: string;
  since: string;
}

/** systemctl show blocks. Description and ActiveEnterTimestamp fill the service list. */
export function parseSystemctlShow(text: string): ServiceDetail[] {
  const rows: ServiceDetail[] = [];
  for (const block of text.split(/\n\s*\n/)) {
    let unit = '';
    let description = '';
    let since = '';
    for (const line of block.split('\n')) {
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const key = line.slice(0, eq);
      const value = line.slice(eq + 1).trim();
      if (key === 'Id') unit = value;
      else if (key === 'Description') description = value;
      else if (key === 'ActiveEnterTimestamp') since = value;
    }
    if (unit.endsWith('.service')) rows.push({ unit, description, since });
  }
  return rows;
}

/** Keep list-units rows when show did not run or failed. */
export function serviceRows(listedText: string, shownText: string | null): ServiceRow[] {
  const units = parseSystemctlUnits(listedText);
  if (shownText == null) return units;
  return withServiceDetails(units, parseSystemctlShow(shownText));
}

export function withServiceDetails(units: ServiceRow[], details: ServiceDetail[]): ServiceRow[] {
  const byUnit = new Map(details.map((row) => [row.unit, row]));
  return units.map((row) => {
    const extra = byUnit.get(row.unit);
    return {
      ...row,
      description: extra?.description || row.description,
      since: extra?.since ?? '',
    };
  });
}

export function parseOsReleasePrettyName(text: string): string {
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('PRETTY_NAME=')) continue;
    const raw = trimmed.slice('PRETTY_NAME='.length).trim();
    if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) return raw.slice(1, -1);
    return raw;
  }
  return '';
}

export function rootFilesystemBytes(
  stats: { bsize: number; blocks: number; bavail: number } | null,
): { rootFreeBytes: number | null; rootTotalBytes: number | null } {
  if (!stats) return { rootFreeBytes: null, rootTotalBytes: null };
  const bsize = Number(stats.bsize);
  if (!Number.isFinite(bsize) || bsize <= 0) return { rootFreeBytes: null, rootTotalBytes: null };
  return {
    rootFreeBytes: Number(stats.bavail) * bsize,
    rootTotalBytes: Number(stats.blocks) * bsize,
  };
}

export interface HostOverview {
  load1: number;
  load5: number;
  load15: number;
  totalMemory: number;
  freeMemory: number;
  uptime: number;
  hostname: string;
  os: string;
  kernel: string;
  cpuModel: string;
  rootFreeBytes: number | null;
  rootTotalBytes: number | null;
}
