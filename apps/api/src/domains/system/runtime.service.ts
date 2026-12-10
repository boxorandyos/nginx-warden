import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { hostUpdateAllowed, webSystemUpdateEnabled } from './maintenance';
import { readNodeBinaryVersion } from './node-binary';
import {
  apiRestartInvocation,
  copyFailureDetail,
  pointEnvDatabaseUrl,
  POSTGRES_COPY_PORT,
  postgresSuccessDetail,
} from './postgres-handoff';
import {
  describeNodeReload,
  describeRuntimes,
  planRuntime,
  runtimeTargets,
  type RuntimeComponent,
} from './runtime-plan';
import { resolveProjectRoot } from './system-update.service';

export { readNodeBinaryVersion };

export interface RuntimeUpgradeResult {
  component: RuntimeComponent;
  executed: boolean;
  detail: string;
  databaseUrlUpdated: boolean;
  apiRestarted: boolean;
}

export interface PostgresCopyResult {
  code: number;
  stderr: string;
}

export interface RuntimeUpgradeOps {
  root: () => string;
  scriptExists: (script: string) => boolean;
  startDetached: (script: string, args: string[], root: string, confirm: string) => Promise<void>;
  runPostgresCopy: (script: string, args: string[], root: string, confirm: string) => Promise<PostgresCopyResult>;
  readEnv: (envPath: string) => string;
  writeEnv: (envPath: string, contents: string) => void;
  restartApi: () => Promise<void>;
}

const PLANNED_POSTGRES = 'DATABASE_URL was not changed and the API was not restarted.';

function envPathFor(root: string): string {
  return path.join(root, 'apps', 'api', '.env');
}

function runBash(
  script: string,
  args: string[],
  root: string,
  confirm: string,
  detached: boolean,
): Promise<PostgresCopyResult> {
  return new Promise((resolve, reject) => {
    const child = spawn('bash', [script, ...args], {
      cwd: root,
      detached,
      stdio: detached ? 'ignore' : ['ignore', 'ignore', 'pipe'],
      env: { ...process.env, [confirm]: '1' },
    });
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderr = (stderr + chunk.toString()).slice(-4000);
    });
    child.on('error', reject);
    if (detached) {
      child.on('spawn', () => {
        child.unref();
        resolve({ code: 0, stderr: '' });
      });
      return;
    }
    child.on('close', (code) => resolve({ code: code ?? 1, stderr }));
  });
}

function writeEnvFile(envPath: string, contents: string): void {
  const mode = fs.statSync(envPath).mode;
  const tmp = `${envPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, contents);
  fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, envPath);
}

async function restartBackend(): Promise<void> {
  const invocation = apiRestartInvocation(process.env.BACKEND_SYSTEMD_UNIT || 'nginx-warden-backend');
  await new Promise<void>((resolve, reject) => {
    const child = spawn(invocation.command, invocation.args, { stdio: 'ignore' });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error('Could not schedule the API restart'));
    });
  });
}

export const defaultRuntimeUpgradeOps: RuntimeUpgradeOps = {
  root: resolveProjectRoot,
  scriptExists: (script) => fs.existsSync(script),
  startDetached: async (script, args, root, confirm) => {
    await runBash(script, args, root, confirm, true);
  },
  runPostgresCopy: (script, args, root, confirm) => runBash(script, args, root, confirm, false),
  readEnv: (envPath) => fs.readFileSync(envPath, 'utf8'),
  writeEnv: writeEnvFile,
  restartApi: restartBackend,
};

export async function listRuntimes() {
  const diskVersion = await readNodeBinaryVersion();
  return {
    components: describeRuntimes(process.version),
    nodeReload: describeNodeReload(process.version, diskVersion),
  };
}

export async function scheduleRuntimeUpgrade(
  component: string,
  ops: RuntimeUpgradeOps = defaultRuntimeUpgradeOps,
): Promise<RuntimeUpgradeResult> {
  const plan = planRuntime(component, hostUpdateAllowed(webSystemUpdateEnabled()));
  if (!plan.executed) {
    const detail = plan.component === 'postgres' ? `${plan.detail} ${PLANNED_POSTGRES}` : plan.detail;
    return {
      component: plan.component,
      executed: false,
      detail,
      databaseUrlUpdated: false,
      apiRestarted: false,
    };
  }

  const spec = runtimeTargets[plan.component];
  const root = ops.root();
  const script = path.join(root, 'scripts', spec.script);
  if (!ops.scriptExists(script)) {
    throw new Error(`Runtime script not found at ${script}. Set NGINX_WARDEN_ROOT to the install directory.`);
  }

  if (plan.component !== 'postgres') {
    await ops.startDetached(script, spec.args, root, spec.confirm);
    return { ...plan, databaseUrlUpdated: false, apiRestarted: false };
  }

  const copy = await ops.runPostgresCopy(script, spec.args, root, spec.confirm);
  if (copy.code !== 0) {
    let envText: string | null = null;
    try {
      envText = ops.readEnv(envPathFor(root));
    } catch {
      envText = null;
    }
    throw new Error(copyFailureDetail(copy.stderr, envText));
  }

  const envPath = envPathFor(root);
  let current: string;
  try {
    current = ops.readEnv(envPath);
  } catch {
    throw new Error('apps/api/.env could not be read. DATABASE_URL was not changed and the API was not restarted. The original volume was kept.');
  }
  let next: string;
  try {
    next = pointEnvDatabaseUrl(current, POSTGRES_COPY_PORT);
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : 'DATABASE_URL could not be updated';
    throw new Error(`${reason} The API was not restarted. The original volume was kept.`);
  }
  ops.writeEnv(envPath, next);
  try {
    await ops.restartApi();
  } catch {
    throw new Error(
      `DATABASE_URL in apps/api/.env now uses port ${POSTGRES_COPY_PORT}, but the API restart did not start. Restart nginx-warden-backend so it uses the copy. The original volume was kept.`,
    );
  }
  return {
    component: 'postgres',
    executed: true,
    detail: postgresSuccessDetail(POSTGRES_COPY_PORT),
    databaseUrlUpdated: true,
    apiRestarted: true,
  };
}
