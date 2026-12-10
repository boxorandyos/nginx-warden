import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import os from 'node:os';
import { ValidationError } from '../../shared/errors/app-error';
import logger from '../../utils/logger';
import { listHostNetworkInterfaceNames } from './network-interfaces.service';
import { resolveProjectRoot } from './system-update.service';
import {
  APT_HISTORY_LOG,
  APT_HISTORY_LOG_GZ,
  APT_HOLD_LIST_ARGV,
  APT_SIMULATE_ARGV,
  HOST_OUTPUT_MAX_BYTES,
  HOST_UPGRADE_LOG,
  IP_ROUTE_ARGV,
  IP_ROUTE6_ARGV,
  LSBLK_ARGV,
  SYSTEMCTL_LIST_ARGV,
  type AptHistoryRecord,
  type AptPending,
  type BlockDevice,
  type HostArgvPlan,
  type HostCommandResult,
  type HostInterface,
  type HostOverview,
  type HostRoute,
  type MountRow,
  type ResolvConf,
  type ServiceRow,
  applyHostPlan,
  currentHostUpdateAllowed,
  mergeIpAddresses,
  parseAptHistory,
  parseAptHolds,
  parseAptPending,
  parseDiskUse,
  parseIpLink,
  parseIpRoutesCombined,
  parseLsblk,
  parseResolvConf,
  parseOsReleasePrettyName,
  serviceRows,
  systemctlShowArgv,
  planAptClean,
  planAptUpdate,
  planFullUpgrade,
  planHold,
  planInterface,
  planPackageAction,
  planPartition,
  planPower,
  planRoute,
  planService,
  rootFilesystemBytes,
  scheduledUpgradeResult,
  trimHostOutput,
} from './host-panel-plan';

const execFileAsync = promisify(execFile);

const SHORT_TIMEOUT_MS = 30_000;
const APT_UPDATE_TIMEOUT_MS = 180_000;
const PACKAGE_TIMEOUT_MS = 600_000;

function asValidation<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Invalid host request';
    throw new ValidationError(message);
  }
}

async function captureArgv(
  argv: string[],
  timeout: number,
  extraEnv?: Record<string, string>,
): Promise<{ stdout: string; stderr: string }> {
  const [bin, ...args] = argv;
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, {
      timeout,
      maxBuffer: 2 * 1024 * 1024,
      env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
    });
    return { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') };
  } catch (error) {
    const failed = error as { stdout?: string; stderr?: string; message?: string };
    const output = trimHostOutput(`${failed.stdout ?? ''}${failed.stderr ?? ''}`).trim();
    throw new Error(output || failed.message || `${bin} failed`);
  }
}

async function runArgv(argv: string[], timeout: number, extraEnv?: Record<string, string>): Promise<string> {
  const { stdout, stderr } = await captureArgv(argv, timeout, extraEnv);
  return trimHostOutput(`${stdout}${stderr ? (stdout ? '\n' : '') + stderr : ''}`);
}

/** JSON readers use stdout only. A warning on stderr must not be parsed. */
async function runStdout(argv: string[], timeout: number): Promise<string> {
  const { stdout } = await captureArgv(argv, timeout);
  return stdout;
}

async function runPlan(plan: HostArgvPlan, timeout: number, extraEnv?: Record<string, string>): Promise<HostCommandResult> {
  return applyHostPlan(plan, (argv) => runArgv(argv, timeout, extraEnv));
}

const APT_ENV = { DEBIAN_FRONTEND: 'noninteractive' };

export function readOverview(): HostOverview {
  const [load1, load5, load15] = os.loadavg();
  let osName = '';
  try {
    osName = parseOsReleasePrettyName(fs.readFileSync('/etc/os-release', 'utf8'));
  } catch (error) {
    logger.warn('Could not read /etc/os-release', error);
  }
  if (!osName) osName = os.type();
  let root = rootFilesystemBytes(null);
  try {
    const stats = fs.statfsSync('/');
    root = rootFilesystemBytes({
      bsize: Number(stats.bsize),
      blocks: Number(stats.blocks),
      bavail: Number(stats.bavail),
    });
  } catch (error) {
    logger.warn('Could not read free space on /', error);
  }
  return {
    load1,
    load5,
    load15,
    totalMemory: os.totalmem(),
    freeMemory: os.freemem(),
    uptime: os.uptime(),
    hostname: os.hostname(),
    os: osName,
    kernel: os.release(),
    cpuModel: os.cpus()[0]?.model?.trim() ?? '',
    rootFreeBytes: root.rootFreeBytes,
    rootTotalBytes: root.rootTotalBytes,
  };
}

async function readAptHistoryText(): Promise<string> {
  const parts: string[] = [];
  if (fs.existsSync(APT_HISTORY_LOG_GZ)) {
    try {
      parts.push(zlib.gunzipSync(fs.readFileSync(APT_HISTORY_LOG_GZ)).toString('utf8'));
    } catch (error) {
      logger.warn('Could not read rotated apt history', error);
    }
  }
  if (fs.existsSync(APT_HISTORY_LOG) && fs.statSync(APT_HISTORY_LOG).isFile()) {
    parts.push(fs.readFileSync(APT_HISTORY_LOG, 'utf8'));
  }
  return parts.join('\n');
}

export interface HostAptView {
  command: string;
  pending: AptPending[];
  pendingOutput: string;
  holds: string[];
  history: AptHistoryRecord[];
}

export async function readApt(): Promise<HostAptView> {
  const [pendingOutput, holdsOutput] = await Promise.all([
    runArgv([...APT_SIMULATE_ARGV], SHORT_TIMEOUT_MS),
    runArgv([...APT_HOLD_LIST_ARGV], SHORT_TIMEOUT_MS),
  ]);
  const historyText = await readAptHistoryText();
  return {
    command: `${APT_SIMULATE_ARGV.join(' ')}\n${APT_HOLD_LIST_ARGV.join(' ')}`,
    pending: parseAptPending(pendingOutput),
    pendingOutput,
    holds: parseAptHolds(holdsOutput),
    history: parseAptHistory(historyText),
  };
}

export async function refreshAptLists(): Promise<HostCommandResult> {
  return runPlan(planAptUpdate(), APT_UPDATE_TIMEOUT_MS, APT_ENV);
}

export async function cleanAptCache(): Promise<HostCommandResult> {
  return runPlan(planAptClean(), SHORT_TIMEOUT_MS, APT_ENV);
}

export async function changePackage(action: unknown, name: unknown): Promise<HostCommandResult> {
  const plan = asValidation(() => planPackageAction(action, name, currentHostUpdateAllowed()));
  return runPlan(plan, PACKAGE_TIMEOUT_MS, APT_ENV);
}

export async function changeHold(action: unknown, name: unknown): Promise<HostCommandResult> {
  const plan = asValidation(() => planHold(action, name, currentHostUpdateAllowed()));
  return runPlan(plan, SHORT_TIMEOUT_MS);
}

async function scheduleFullUpgrade(plan: HostArgvPlan): Promise<HostCommandResult> {
  const root = resolveProjectRoot();
  const script = path.join(root, 'scripts', 'host-full-upgrade.sh');
  if (!fs.existsSync(script) || !fs.statSync(script).isFile()) {
    throw new Error(`Full upgrade script not found at ${script}. Set NGINX_WARDEN_ROOT to the install directory.`);
  }
  const scriptAbs = path.resolve(script);
  const unitName = `nginx-warden-full-upgrade-${Date.now()}`;
  const child = spawn(
    'systemd-run',
    [
      `--unit=${unitName}`,
      '--collect',
      '--no-block',
      `-pWorkingDirectory=${root}`,
      `-pStandardOutput=append:${HOST_UPGRADE_LOG}`,
      `-pStandardError=append:${HOST_UPGRADE_LOG}`,
      '-E',
      `HOST_UPGRADE_ID=${unitName}`,
      'bash',
      scriptAbs,
    ],
    {
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, DEBIAN_FRONTEND: 'noninteractive', HOST_UPGRADE_ID: unitName },
    },
  );
  child.on('error', (error: Error) => {
    logger.error('Failed to start systemd-run for host full upgrade', error);
  });
  child.unref();
  if (child.pid === undefined) {
    throw new Error('Could not start full upgrade');
  }
  logger.info('Host full upgrade scheduled via systemd-run', { pid: child.pid, unitName });
  return scheduledUpgradeResult(plan, unitName);
}

export async function runFullUpgrade(): Promise<HostCommandResult> {
  const plan = planFullUpgrade(currentHostUpdateAllowed());
  if (!plan.executed) {
    return { command: plan.command, executed: false, output: plan.output };
  }
  return scheduleFullUpgrade(plan);
}

export interface HostUpgradeLog {
  content: string;
  path: string;
  exists: boolean;
  truncated: boolean;
}

export async function readFullUpgradeLog(): Promise<HostUpgradeLog> {
  const logPath = path.resolve(HOST_UPGRADE_LOG);
  if (!fs.existsSync(logPath) || !fs.statSync(logPath).isFile()) {
    return { content: '', path: logPath, exists: false, truncated: false };
  }
  const stat = fs.statSync(logPath);
  if (stat.size === 0) {
    return { content: '', path: logPath, exists: true, truncated: false };
  }
  const start = stat.size > HOST_OUTPUT_MAX_BYTES ? stat.size - HOST_OUTPUT_MAX_BYTES : 0;
  const truncated = start > 0;
  const len = stat.size - start;
  const buf = Buffer.alloc(len);
  const fh = await open(logPath, 'r');
  try {
    await fh.read(buf, 0, len, start);
  } finally {
    await fh.close();
  }
  let content = buf.toString('utf8');
  if (truncated) {
    content = `…(truncated, showing last ${HOST_OUTPUT_MAX_BYTES} bytes)\n${content}`;
  }
  return { content, path: logPath, exists: true, truncated };
}

export interface HostNetworkView {
  command: string;
  interfaces: HostInterface[];
  routes: HostRoute[];
  dns: ResolvConf;
}

export async function readNetwork(): Promise<HostNetworkView> {
  const [link, addr, route4, route6] = await Promise.all([
    runStdout(['ip', '-json', 'link'], SHORT_TIMEOUT_MS),
    runStdout(['ip', '-json', 'addr'], SHORT_TIMEOUT_MS),
    runStdout([...IP_ROUTE_ARGV], SHORT_TIMEOUT_MS),
    runStdout([...IP_ROUTE6_ARGV], SHORT_TIMEOUT_MS).catch(() => '[]'),
  ]);
  let dns: ResolvConf = { nameservers: [], search: [], options: [] };
  try {
    dns = parseResolvConf(fs.readFileSync('/etc/resolv.conf', 'utf8'));
  } catch (error) {
    logger.warn('Could not read /etc/resolv.conf', error);
  }
  return {
    command: `ip -json link\nip -json addr\n${IP_ROUTE_ARGV.join(' ')}\n${IP_ROUTE6_ARGV.join(' ')}`,
    interfaces: mergeIpAddresses(parseIpLink(link), addr),
    routes: parseIpRoutesCombined(route4, route6),
    dns,
  };
}

export async function changeInterface(action: unknown, name: unknown, cidr: unknown): Promise<HostCommandResult> {
  const ifaces = await listHostNetworkInterfaceNames();
  const plan = asValidation(() => planInterface(action, name, cidr, ifaces, currentHostUpdateAllowed()));
  return runPlan(plan, SHORT_TIMEOUT_MS);
}

export async function changeRoute(
  action: unknown,
  destination: unknown,
  via: unknown,
  dev: unknown,
): Promise<HostCommandResult> {
  const ifaces = await listHostNetworkInterfaceNames();
  const plan = asValidation(() => planRoute(action, destination, via, dev, ifaces, currentHostUpdateAllowed()));
  return runPlan(plan, SHORT_TIMEOUT_MS);
}

export interface HostDiskView {
  command: string;
  mounts: MountRow[];
  devices: BlockDevice[];
}

export async function readDisks(): Promise<HostDiskView> {
  const [bytes, inodes, blocks] = await Promise.all([
    runArgv(['df', '-B1', '-P'], SHORT_TIMEOUT_MS),
    runArgv(['df', '-P', '-i'], SHORT_TIMEOUT_MS),
    runStdout([...LSBLK_ARGV], SHORT_TIMEOUT_MS),
  ]);
  return {
    command: `df -B1 -P\ndf -P -i\n${LSBLK_ARGV.join(' ')}`,
    mounts: parseDiskUse(bytes, inodes),
    devices: parseLsblk(blocks),
  };
}

export async function growPartition(disk: unknown, partition: unknown, action: unknown): Promise<HostCommandResult> {
  const plan = asValidation(() => planPartition(disk, partition, currentHostUpdateAllowed(), action));
  return runPlan(plan, SHORT_TIMEOUT_MS);
}

export interface HostServiceView {
  command: string;
  units: ServiceRow[];
}

export async function readServices(): Promise<HostServiceView> {
  const listed = await runStdout([...SYSTEMCTL_LIST_ARGV], SHORT_TIMEOUT_MS);
  const units = serviceRows(listed, null);
  const showArgv = systemctlShowArgv(units.map((row) => row.unit));
  const listCommand = SYSTEMCTL_LIST_ARGV.join(' ');
  if (!showArgv) return { command: listCommand, units };
  const command = `${listCommand}\n${showArgv.join(' ')}`;
  try {
    const shown = await runStdout(showArgv, SHORT_TIMEOUT_MS);
    return { command, units: serviceRows(listed, shown) };
  } catch (error) {
    logger.warn('Host service details were not read', error);
    return { command, units };
  }
}

export async function changePower(action: unknown): Promise<HostCommandResult> {
  const plan = asValidation(() => planPower(action, currentHostUpdateAllowed()));
  return runPlan(plan, SHORT_TIMEOUT_MS);
}

export async function changeService(action: unknown, unit: unknown): Promise<HostCommandResult> {
  const plan = asValidation(() => planService(action, unit, currentHostUpdateAllowed()));
  return runPlan(plan, SHORT_TIMEOUT_MS);
}
