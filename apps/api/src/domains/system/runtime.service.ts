import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { hostUpdateAllowed, webSystemUpdateEnabled } from './maintenance';
import {
  NODE_BINARY_PATH,
  describeNodeReload,
  describeRuntimes,
  nodeMajor,
  planRuntime,
  runtimeTargets,
  type RuntimeComponent,
} from './runtime-plan';
import { resolveProjectRoot } from './system-update.service';

const execFileAsync = promisify(execFile);

/** Version reported by the Node binary on disk, or null when it cannot be read. */
export async function readNodeBinaryVersion(binary = NODE_BINARY_PATH): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(binary, ['-v'], { timeout: 5_000 });
    const line = stdout.trim().split(/\s+/)[0] ?? '';
    if (nodeMajor(line) === null) return null;
    return line;
  } catch {
    return null;
  }
}

export async function listRuntimes() {
  const diskVersion = await readNodeBinaryVersion();
  return {
    components: describeRuntimes(process.version),
    nodeReload: describeNodeReload(process.version, diskVersion),
  };
}

export async function scheduleRuntimeUpgrade(component: string): Promise<{ component: RuntimeComponent; executed: boolean; detail: string }> {
  const productEnabled = webSystemUpdateEnabled();
  const plan = planRuntime(component, hostUpdateAllowed(productEnabled));
  if (!plan.executed) return plan;
  const spec = runtimeTargets[plan.component];
  const root = resolveProjectRoot();
  const script = path.join(root, 'scripts', spec.script);
  if (!fs.existsSync(script)) {
    throw new Error(`Runtime script not found at ${script}. Set NGINX_WARDEN_ROOT to the install directory.`);
  }
  await new Promise<void>((resolve, reject) => {
    const child = spawn('bash', [script, ...spec.args], {
      cwd: root,
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, [spec.confirm]: '1' },
    });
    child.on('error', reject);
    child.on('spawn', () => {
      child.unref();
      resolve();
    });
  });
  return plan;
}
