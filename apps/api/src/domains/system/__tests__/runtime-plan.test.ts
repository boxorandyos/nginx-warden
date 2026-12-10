import { describe, expect, it } from 'vitest';
import { describeNodeReload, describeRuntimes, nodeReloadNeeded, nodeReloadSkip, planNodeReload, planRuntime } from '../runtime-plan';

describe('runtime upgrades', () => {
  it('offers Node 22 on a new install and names Node 24 as the current LTS', () => {
    const node = describeRuntimes('v20.19.0').find((row) => row.id === 'node');
    expect(node?.newInstall).toBe('22');
    expect(node?.latestLts).toBe('24');
    const postgres = describeRuntimes('v22.14.0').find((row) => row.id === 'postgres');
    expect(postgres?.newInstall).toBe('18');
    expect(postgres?.note).toContain('original volume is kept');
    expect(postgres?.note).toContain('planned move does not change the env file');
  });

  it('plans the script until host updates are enabled', () => {
    expect(planRuntime('node', false).executed).toBe(false);
    expect(planRuntime('node', false).detail).toContain('upgrade-node.sh 22');
    expect(planRuntime('postgres', true)).toEqual({
      component: 'postgres',
      executed: true,
      detail: 'scheduled: bash scripts/upgrade-postgres.sh 18 --port 15440',
    });
    expect(() => planRuntime('redis', true)).toThrow(/component/);
  });

  it('asks for a reload only when the on-disk major is one this API can run', () => {
    expect(nodeReloadNeeded('v20.19.0', 'v22.14.0')).toBe(true);
    expect(nodeReloadNeeded('v24.11.0', 'v22.14.0')).toBe(true);
    expect(nodeReloadNeeded('v22.14.0', 'v22.21.0')).toBe(false);
    expect(nodeReloadNeeded('v22.14.0', 'v22.14.0')).toBe(false);
    expect(nodeReloadNeeded('v22.14.0', null)).toBe(false);
    expect(nodeReloadNeeded('v22.14.0', 'not-a-version')).toBe(false);
    expect(nodeReloadNeeded('v18.20.0', 'v20.11.0')).toBe(false);
    expect(nodeReloadNeeded('v20.19.0', 'v24.1.0')).toBe(false);
    expect(nodeReloadNeeded('v22.14.0', 'v26.0.0')).toBe(false);
    expect(nodeReloadSkip('v20.19.0', 'v24.1.0')).toBe('unsupported');
    expect(nodeReloadSkip('v22.14.0', 'v26.0.0')).toBe('unsupported');
    expect(nodeReloadSkip('v22.14.0', 'v22.21.0')).toBe('current');
    expect(nodeReloadSkip('v22.14.0', null)).toBe('unreadable');
    expect(nodeReloadSkip('v22.14.0', 'not-a-version')).toBe('unreadable');
    expect(nodeReloadSkip('v20.19.0', 'v22.14.0')).toBeNull();
    expect(describeNodeReload('v20.19.0', 'v22.14.0')).toEqual({
      reload: true,
      processVersion: 'v20.19.0',
      diskVersion: 'v22.14.0',
      targetMajor: 22,
      targetOnDisk: true,
    });
    expect(describeNodeReload('v20.19.0', 'v20.11.0')).toMatchObject({ reload: false, targetOnDisk: false });
    expect(describeNodeReload('v20.19.0', 'v24.1.0')).toMatchObject({ reload: false, targetOnDisk: false });
    expect(describeNodeReload('v22.14.0', 'v26.0.0')).toMatchObject({ reload: false, targetOnDisk: false });
    expect(describeNodeReload('v22.11.0', null)).toMatchObject({ reload: false, targetOnDisk: false, diskVersion: null });
  });

  it('plans scripts/update.sh with no git pull until host updates are enabled', () => {
    const planned = planNodeReload(false);
    expect(planned.executed).toBe(false);
    expect(planned.detail).toBe('scripts/update.sh (set WARDEN_ALLOW_HOST_UPDATE=1 to run it)');
    expect(planned.detail).not.toMatch(/git|apply-update-from-remote|upgrade-node/);
    expect(planNodeReload(true)).toEqual({ executed: true, detail: 'scheduled: scripts/update.sh' });
  });
});