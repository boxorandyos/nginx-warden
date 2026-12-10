import fs from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import logger from '../../utils/logger';
import { isGitBranchName, isGitRemoteName } from './host-flags';
import { HOST_UPDATE_HINT, hostUpdateAllowed, webSystemUpdateEnabled } from './maintenance';
import { readNodeBinaryVersion } from './node-binary';
import { nodeMajor, nodeReloadSkip, planNodeReload, type NodeReloadSkip } from './runtime-plan';

/** Same path as scripts/update.sh (LOG_FILE) — shown in API response */
export const NGINX_WARDEN_UI_UPDATE_LOG = '/var/log/nginx-warden-ui-update.log';

const LOG_TAIL_MAX_BYTES = 120_000;

export type SystemUpdateLogPayload = {
  content: string;
  path: string;
  exists: boolean;
  truncated: boolean;
};

function resolveUiUpdateLogPath(): string {
  const fromEnv = process.env.NGINX_WARDEN_UI_UPDATE_LOG?.trim();
  return fromEnv && fromEnv.length > 0 ? fromEnv : NGINX_WARDEN_UI_UPDATE_LOG;
}

/**
 * Read the tail of the UI update log (same file scripts/update.sh writes to).
 */
export async function readSystemUpdateLogTail(): Promise<SystemUpdateLogPayload> {
  const logPath = path.resolve(resolveUiUpdateLogPath());
  if (!fs.existsSync(logPath) || !fs.statSync(logPath).isFile()) {
    return { content: '', path: logPath, exists: false, truncated: false };
  }
  const stat = fs.statSync(logPath);
  if (stat.size === 0) {
    return { content: '', path: logPath, exists: true, truncated: false };
  }
  const start = stat.size > LOG_TAIL_MAX_BYTES ? stat.size - LOG_TAIL_MAX_BYTES : 0;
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
    content = `…(truncated, showing last ${LOG_TAIL_MAX_BYTES} bytes)\n${content}`;
  }
  return { content, path: logPath, exists: true, truncated };
}

export type SystemUpdateResult = {
  output: string;
  scheduled: boolean;
  logFile: string;
  /**
   * Set only when the on-disk major is one this API cannot run.
   * A finished move or an unreadable binary uses `reloadSkip` instead.
   */
  refused?: boolean;
  reloadSkip?: NodeReloadSkip;
};

/**
 * Resolve monorepo root (parent of apps/api). Override with NGINX_WARDEN_ROOT on the API host.
 */
export function resolveProjectRoot(): string {
  const env = process.env.NGINX_WARDEN_ROOT || process.env.NGINX_WARDEN_HOME;
  if (env && env.trim()) {
    return path.resolve(env.trim());
  }
  return path.resolve(process.cwd(), '..', '..');
}

/** Env keys forwarded into the transient unit (git/update need PATH; config from API .env). */
const SYSTEMD_RUN_ENV_KEYS = [
  'PATH',
  'HOME',
  'LANG',
  'UPDATE_GIT_REMOTE',
  'UPDATE_GIT_BRANCH',
  'UPDATE_GIT_NO_STASH',
  'NGINX_WARDEN_ROOT',
  'NGINX_WARDEN_HOME',
  'NGINX_WARDEN_UI_UPDATE_LOG',
] as const;

function systemdRunEnvArgs(env: Record<string, string | undefined>): string[] {
  const args: string[] = [];
  for (const k of SYSTEMD_RUN_ENV_KEYS) {
    const v = env[k];
    if (v !== undefined && v !== '') {
      args.push('-E', `${k}=${v}`);
    }
  }
  return args;
}

/**
 * Schedule git pull + scripts/update.sh in a separate transient systemd unit.
 *
 * A normal detached child still shares the backend service cgroup; `systemctl stop nginx-warden-backend`
 * in update.sh then waits until that cgroup is empty, but the shell running update.sh is still in it → hang.
 * `systemd-run` starts the script in its own cgroup so the stop can complete.
 */
export async function runGithubUpdateAndInstallScript(): Promise<SystemUpdateResult> {
  const productEnabled = webSystemUpdateEnabled();
  if (!hostUpdateAllowed(productEnabled)) {
    return {
      output: `planned: scripts/apply-update-from-remote.sh (${HOST_UPDATE_HINT})`,
      scheduled: false,
      logFile: NGINX_WARDEN_UI_UPDATE_LOG,
    };
  }

  const root = resolveProjectRoot();
  const wrapperScript = path.join(root, 'scripts', 'apply-update-from-remote.sh');
  const updateScript = path.join(root, 'scripts', 'update.sh');

  if (!fs.existsSync(updateScript) || !fs.statSync(updateScript).isFile()) {
    throw new Error(
      `Update script not found at ${updateScript}. Set NGINX_WARDEN_ROOT to your Nginx Warden install directory.`
    );
  }

  if (!fs.existsSync(wrapperScript) || !fs.statSync(wrapperScript).isFile()) {
    throw new Error(
      `apply-update-from-remote.sh not found at ${wrapperScript}. Ensure the repo is complete.`
    );
  }

  const branch = (process.env.UPDATE_GIT_BRANCH || 'main').trim();
  const remote = (process.env.UPDATE_GIT_REMOTE || 'origin').trim();
  if (!isGitBranchName(branch) || !isGitRemoteName(remote)) {
    throw new Error('Invalid UPDATE_GIT_BRANCH or UPDATE_GIT_REMOTE');
  }

  const wrapperAbs = path.resolve(wrapperScript);
  const unitName = `nginx-warden-apply-update-${Date.now()}`;
  const child = spawn(
    'systemd-run',
    [
      `--unit=${unitName}`,
      '--collect',
      '--no-block',
      `-pWorkingDirectory=${root}`,
      ...systemdRunEnvArgs(process.env),
      'bash',
      wrapperAbs,
    ],
    {
      detached: true,
      stdio: 'ignore',
      env: process.env,
    }
  );

  child.on('error', (err: Error) => {
    logger.error('Failed to start systemd-run for apply-update-from-remote.sh', err);
  });

  child.unref();

  if (child.pid === undefined) {
    throw new Error('Could not start background update process');
  }

  const output = [
    'Update scheduled as a transient systemd unit (separate cgroup from the API).',
    `Progress is written to: ${NGINX_WARDEN_UI_UPDATE_LOG}`,
    'On the server: sudo tail -f ' + NGINX_WARDEN_UI_UPDATE_LOG,
    'Services will stop and restart during the run; refresh the portal after a few minutes.',
  ].join('\n');

  logger.info('System update scheduled via systemd-run', { pid: child.pid, unitName, root });

  return {
    output,
    scheduled: true,
    logFile: NGINX_WARDEN_UI_UPDATE_LOG,
  };
}

/**
 * Upgrade the allowlisted host packages (nginx, keepalived, crowdsec, and TLS tools).
 * The package list lives in scripts/update-packages.sh and is not taken from the request.
 */
export async function runPackageUpdateScript(): Promise<SystemUpdateResult> {
  const productEnabled = webSystemUpdateEnabled();
  if (!hostUpdateAllowed(productEnabled)) {
    return {
      output: `planned: scripts/update-packages.sh (${HOST_UPDATE_HINT})`,
      scheduled: false,
      logFile: NGINX_WARDEN_UI_UPDATE_LOG,
    };
  }

  const root = resolveProjectRoot();
  const script = path.join(root, 'scripts', 'update-packages.sh');
  if (!fs.existsSync(script) || !fs.statSync(script).isFile()) {
    throw new Error(`Package update script not found at ${script}. Set NGINX_WARDEN_ROOT to the install directory.`);
  }

  const scriptAbs = path.resolve(script);
  const unitName = `nginx-warden-package-update-${Date.now()}`;
  const child = spawn(
    'systemd-run',
    [
      `--unit=${unitName}`,
      '--collect',
      '--no-block',
      `-pWorkingDirectory=${root}`,
      ...systemdRunEnvArgs(process.env),
      'bash',
      scriptAbs,
    ],
    { detached: true, stdio: 'ignore', env: process.env }
  );
  child.on('error', (err: Error) => {
    logger.error('Failed to start systemd-run for update-packages.sh', err);
  });
  child.unref();
  if (child.pid === undefined) {
    throw new Error('Could not start package update');
  }

  logger.info('Package update scheduled via systemd-run', { pid: child.pid, unitName, root });
  return {
    output: `Package update scheduled.\nProgress is written to: ${NGINX_WARDEN_UI_UPDATE_LOG}`,
    scheduled: true,
    logFile: NGINX_WARDEN_UI_UPDATE_LOG,
  };
}

function nodeReloadSkipOutput(reason: NodeReloadSkip, diskVersion: string | null): string {
  if (reason === 'unsupported') {
    return `refused: scripts/update.sh (Node ${nodeMajor(diskVersion)} on disk is not a major this API can run)`;
  }
  if (reason === 'current') {
    return 'skipped: scripts/update.sh (the API process already matches the Node major on disk)';
  }
  return 'skipped: scripts/update.sh (the Node binary on disk could not be read)';
}

/**
 * Rebuild and restart on the Node binary already on disk.
 * Runs scripts/update.sh in its own systemd unit. Does not pull git.
 * Only a major Move Node already allows (Node 22 today) can be reloaded onto.
 * `spawnImpl` is the process starter; tests pass a fake so the host is never touched.
 */
export async function runNodeReloadScript(
  spawnImpl: typeof spawn = spawn,
  readDisk: () => Promise<string | null> = readNodeBinaryVersion,
  processVersion: string = process.version,
): Promise<SystemUpdateResult> {
  const diskVersion = await readDisk();
  const skip = nodeReloadSkip(processVersion, diskVersion);
  if (skip) {
    return {
      output: nodeReloadSkipOutput(skip, diskVersion),
      scheduled: false,
      refused: skip === 'unsupported',
      reloadSkip: skip,
      logFile: NGINX_WARDEN_UI_UPDATE_LOG,
    };
  }

  const plan = planNodeReload(hostUpdateAllowed(webSystemUpdateEnabled()));
  if (!plan.executed) {
    return {
      output: `planned: ${plan.detail}`,
      scheduled: false,
      logFile: NGINX_WARDEN_UI_UPDATE_LOG,
    };
  }

  const root = resolveProjectRoot();
  const script = path.join(root, 'scripts', 'update.sh');
  if (!fs.existsSync(script) || !fs.statSync(script).isFile()) {
    throw new Error(`Update script not found at ${script}. Set NGINX_WARDEN_ROOT to the install directory.`);
  }

  const scriptAbs = path.resolve(script);
  const unitName = `nginx-warden-node-reload-${Date.now()}`;
  const child = spawnImpl(
    'systemd-run',
    [
      `--unit=${unitName}`,
      '--collect',
      '--no-block',
      `-pWorkingDirectory=${root}`,
      ...systemdRunEnvArgs(process.env),
      'bash',
      scriptAbs,
    ],
    { detached: true, stdio: 'ignore', env: process.env },
  );
  child.on('error', (err: Error) => {
    logger.error('Failed to start systemd-run for update.sh', err);
  });
  child.unref();
  if (child.pid === undefined) {
    throw new Error('Could not start Node reload');
  }

  logger.info('Node reload scheduled via systemd-run', { pid: child.pid, unitName, root });
  return {
    output: [
      'Node reload scheduled as a transient systemd unit (separate cgroup from the API).',
      'It rebuilds and restarts the services on the Node binary on disk. It does not pull git.',
      `Progress is written to: ${NGINX_WARDEN_UI_UPDATE_LOG}`,
      'On the server: sudo tail -f ' + NGINX_WARDEN_UI_UPDATE_LOG,
    ].join('\n'),
    scheduled: true,
    logFile: NGINX_WARDEN_UI_UPDATE_LOG,
  };
}
