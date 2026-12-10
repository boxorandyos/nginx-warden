import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readNodeBinaryVersion } from '../runtime.service';
import { runNodeReloadScript } from '../system-update.service';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../../');

const envKeys = ['ENABLE_WEB_SYSTEM_UPDATE', 'WARDEN_ALLOW_HOST_UPDATE', 'NGINX_WARDEN_ROOT', 'NGINX_WARDEN_HOME'] as const;
const originalEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));

function restoreEnv(): void {
  for (const key of envKeys) {
    const value = originalEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function setEnv(values: Partial<Record<(typeof envKeys)[number], string | undefined>>): void {
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function fakeSpawn() {
  const child = { pid: 5150, on: vi.fn(), unref: vi.fn() };
  const spawnImpl = vi.fn(() => child) as unknown as typeof spawn;
  return { spawnImpl, child };
}

/** Disk is Node 22 while the API process is still on 20, the case Move Node leaves behind. */
const node22OnDisk = async () => 'v22.14.0';
const processOnNode20 = 'v20.19.0';

describe('node reload script', () => {
  afterEach(() => {
    restoreEnv();
  });

  it('reads the version from a node binary and ignores a missing one', async () => {
    await expect(readNodeBinaryVersion(process.execPath)).resolves.toBe(process.version);
    await expect(readNodeBinaryVersion('/tmp/nginx-warden-missing-node')).resolves.toBeNull();
  });

  it('does not start update.sh when host updates are only planned', async () => {
    const { spawnImpl } = fakeSpawn();
    setEnv({
      NGINX_WARDEN_ROOT: '/tmp/nginx-warden-not-an-install',
      ENABLE_WEB_SYSTEM_UPDATE: '1',
      WARDEN_ALLOW_HOST_UPDATE: '0',
    });

    const result = await runNodeReloadScript(spawnImpl, node22OnDisk, processOnNode20);

    expect(result.scheduled).toBe(false);
    expect(result.output).toBe('planned: scripts/update.sh (set WARDEN_ALLOW_HOST_UPDATE=1 to run it)');
    expect(spawnImpl).not.toHaveBeenCalled();
  });

  it('stays planned when the product flag is off', async () => {
    const { spawnImpl } = fakeSpawn();
    setEnv({ ENABLE_WEB_SYSTEM_UPDATE: undefined, WARDEN_ALLOW_HOST_UPDATE: undefined });

    const result = await runNodeReloadScript(spawnImpl, node22OnDisk, processOnNode20);

    expect(result.scheduled).toBe(false);
    expect(result.output).toContain('scripts/update.sh');
    expect(spawnImpl).not.toHaveBeenCalled();
  });

  it('runs scripts/update.sh in its own unit and does not pull git', async () => {
    expect(fs.existsSync(path.join(repoRoot, 'scripts', 'update.sh'))).toBe(true);
    const { spawnImpl } = fakeSpawn();
    setEnv({
      NGINX_WARDEN_ROOT: repoRoot,
      NGINX_WARDEN_HOME: undefined,
      ENABLE_WEB_SYSTEM_UPDATE: '1',
      WARDEN_ALLOW_HOST_UPDATE: undefined,
    });

    const result = await runNodeReloadScript(spawnImpl, node22OnDisk, processOnNode20);

    expect(result.scheduled).toBe(true);
    expect(result.output).toContain('does not pull git');
    expect(spawnImpl).toHaveBeenCalledTimes(1);
    const call = (spawnImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(call[0]).toBe('systemd-run');
    const args = call[1] as string[];
    expect(args[0]).toMatch(/^--unit=nginx-warden-node-reload-\d+$/);
    expect(args).toEqual(expect.arrayContaining(['--collect', '--no-block', `-pWorkingDirectory=${repoRoot}`]));
    const bashAt = args.indexOf('bash');
    expect(args.slice(bashAt)).toEqual(['bash', path.join(repoRoot, 'scripts', 'update.sh')]);
    expect(args.join('\n')).not.toContain('apply-update-from-remote');
    expect(args.slice(bashAt).join(' ')).not.toMatch(/\bgit\b/);
  });

  it('does not spawn when the update script is missing', async () => {
    const { spawnImpl } = fakeSpawn();
    setEnv({
      NGINX_WARDEN_ROOT: '/tmp/nginx-warden-not-an-install',
      NGINX_WARDEN_HOME: undefined,
      WARDEN_ALLOW_HOST_UPDATE: '1',
    });

    await expect(runNodeReloadScript(spawnImpl, node22OnDisk, processOnNode20)).rejects.toThrow(/update\.sh/);
    expect(spawnImpl).not.toHaveBeenCalled();
  });

  it('does not schedule update.sh when the Node major on disk is not one this API can run', async () => {
    setEnv({
      NGINX_WARDEN_ROOT: repoRoot,
      NGINX_WARDEN_HOME: undefined,
      ENABLE_WEB_SYSTEM_UPDATE: '1',
      WARDEN_ALLOW_HOST_UPDATE: '1',
    });

    for (const disk of ['v24.11.0', 'v26.0.0']) {
      const { spawnImpl } = fakeSpawn();
      const result = await runNodeReloadScript(spawnImpl, async () => disk, processOnNode20);
      expect(result.scheduled).toBe(false);
      expect(result.refused).toBe(true);
      expect(result.reloadSkip).toBe('unsupported');
      expect(result.output).toContain('not a major this API can run');
      expect(result.output).not.toContain('planned:');
      expect(spawnImpl).not.toHaveBeenCalled();
    }
  });

  it('does not call a finished move or an unreadable binary a major this API cannot run', async () => {
    setEnv({
      NGINX_WARDEN_ROOT: repoRoot,
      NGINX_WARDEN_HOME: undefined,
      ENABLE_WEB_SYSTEM_UPDATE: '1',
      WARDEN_ALLOW_HOST_UPDATE: '1',
    });

    const finishedSpawn = fakeSpawn().spawnImpl;
    const finished = await runNodeReloadScript(finishedSpawn, async () => 'v22.14.0', 'v22.21.0');
    expect(finished.scheduled).toBe(false);
    expect(finished.refused).not.toBe(true);
    expect(finished.reloadSkip).toBe('current');
    expect(finished.output).not.toContain('not a major this API can run');
    expect(finishedSpawn).not.toHaveBeenCalled();

    const unreadableSpawn = fakeSpawn().spawnImpl;
    const unreadable = await runNodeReloadScript(unreadableSpawn, async () => null, processOnNode20);
    expect(unreadable.scheduled).toBe(false);
    expect(unreadable.refused).not.toBe(true);
    expect(unreadable.reloadSkip).toBe('unreadable');
    expect(unreadable.output).toContain('could not be read');
    expect(unreadable.output).not.toContain('not a major this API can run');
    expect(unreadableSpawn).not.toHaveBeenCalled();
  });
});
