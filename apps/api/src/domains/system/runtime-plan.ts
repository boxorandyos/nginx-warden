import { HOST_UPDATE_HINT } from './maintenance';
import { POSTGRES_COPY_PORT } from './postgres-handoff';

export type RuntimeComponent = 'node' | 'postgres';

/** NodeSource installs this path. The API process keeps the major it started with. */
export const NODE_BINARY_PATH = '/usr/bin/node';

export interface RuntimeTarget {
  script: string;
  args: string[];
  confirm: string;
}

/** Node 22 is the newest LTS Prisma 5 in this API can run. Node 24 is the current LTS. */
export const runtimeTargets: Record<RuntimeComponent, RuntimeTarget> = {
  node: { script: 'upgrade-node.sh', args: ['22'], confirm: 'UPGRADE_NODE_CONFIRM' },
  postgres: {
    script: 'upgrade-postgres.sh',
    args: ['18', '--port', String(POSTGRES_COPY_PORT)],
    confirm: 'UPGRADE_POSTGRES_CONFIRM',
  },
};

export interface RuntimeRow {
  id: RuntimeComponent | 'pnpm';
  current: string;
  newInstall: string;
  latestLts: string;
  note: string;
  canRun: boolean;
}

export function describeRuntimes(nodeVersion: string): RuntimeRow[] {
  return [
    {
      id: 'node',
      current: nodeVersion,
      newInstall: '22',
      latestLts: '24',
      note: 'A machine with no Node gets 22. Node 24 is the current long-term support release. Prisma 5 in this API does not run on it, so the console moves a server to 22.',
      canRun: true,
    },
    {
      id: 'postgres',
      current: 'the nginx-warden-postgres container',
      newInstall: '18',
      latestLts: '18',
      note: 'A new volume uses Postgres 18. When the copy succeeds, DATABASE_URL is pointed at that volume and the API restarts. The original volume is kept. A planned move does not change the env file or restart the API.',
      canRun: true,
    },
    {
      id: 'pnpm',
      current: '8.15.0',
      newInstall: '8.15.0',
      latestLts: '8.15.0',
      note: 'pnpm has no long-term support line. It follows packageManager in package.json so the lockfile still installs.',
      canRun: false,
    },
  ];
}

/** Majors Move Node installs. Prisma 5 in this API runs on these and not on Node 24 or 26. */
export function supportedNodeMajors(): number[] {
  return runtimeTargets.node.args.map((arg) => Number(arg)).filter((major) => Number.isInteger(major));
}

export interface NodeReloadStatus {
  /** True when the on-disk major is one this API can run and the process is on another major. */
  reload: boolean;
  processVersion: string;
  diskVersion: string | null;
  /** Major that Move Node installs. */
  targetMajor: number;
  /** True once the binary on disk is already that major. */
  targetOnDisk: boolean;
}

export function nodeMajor(version: string | null | undefined): number | null {
  if (!version) return null;
  const match = /^v?(\d+)/.exec(version.trim());
  if (!match) return null;
  const major = Number(match[1]);
  return Number.isInteger(major) ? major : null;
}

/** Why a reload must not start. `unsupported` is the only cannot-run case. */
export type NodeReloadSkip = 'unsupported' | 'current' | 'unreadable';

export function nodeReloadSkip(processVersion: string, diskVersion: string | null | undefined): NodeReloadSkip | null {
  const disk = nodeMajor(diskVersion);
  if (disk === null) return 'unreadable';
  if (!supportedNodeMajors().includes(disk)) return 'unsupported';
  const running = nodeMajor(processVersion);
  if (running === null) return 'unreadable';
  if (running === disk) return 'current';
  return null;
}

export function nodeReloadNeeded(processVersion: string, diskVersion: string | null | undefined): boolean {
  return nodeReloadSkip(processVersion, diskVersion) === null;
}

export function describeNodeReload(
  processVersion: string,
  diskVersion: string | null,
  targetMajor = Number(runtimeTargets.node.args[0]),
): NodeReloadStatus {
  const disk = nodeMajor(diskVersion);
  return {
    reload: nodeReloadNeeded(processVersion, diskVersion),
    processVersion,
    diskVersion,
    targetMajor,
    targetOnDisk: disk !== null && disk === targetMajor,
  };
}

/** Rebuild and restart on the Node binary already on disk. Does not pull git. */
export function planNodeReload(allow: boolean): { executed: boolean; detail: string } {
  const command = 'scripts/update.sh';
  if (!allow) {
    return { executed: false, detail: `${command} (${HOST_UPDATE_HINT})` };
  }
  return { executed: true, detail: `scheduled: ${command}` };
}

export function planRuntime(component: string, allow: boolean): { component: RuntimeComponent; executed: boolean; detail: string } {
  if (component !== 'node' && component !== 'postgres') {
    throw new Error('component must be node or postgres');
  }
  const spec = runtimeTargets[component];
  const detail = `bash scripts/${spec.script} ${spec.args.join(' ')}`;
  if (!allow) {
    return { component, executed: false, detail: `${detail} (set WARDEN_ALLOW_HOST_UPDATE=1 to run it)` };
  }
  return { component, executed: true, detail: `scheduled: ${detail}` };
}
