import { describe, expect, it } from 'vitest';
import { HOST_UPDATE_HINT } from '../maintenance';
import {
  APT_SIMULATE_ARGV,
  HOST_UPGRADE_LOG,
  IP_ROUTE6_ARGV,
  LSBLK_ARGV,
  applyHostPlan,
  assertDiskCommandAllowed,
  currentHostUpdateAllowed,
  parseAptHistory,
  parseAptPending,
  parseIpRoutes,
  parseIpRoutesCombined,
  parseLsblk,
  planAptClean,
  planAptUpdate,
  planFullUpgrade,
  planHold,
  planInterface,
  planPackageAction,
  planPartition,
  planRoute,
  planService,
  scheduledUpgradeResult,
  upgradeFailureMarker,
  upgradeLogFinished,
  upgradeLogOutcome,
  upgradeRunMarker,
} from '../host-panel-plan';

const ifaces = ['eth0', 'ens3'];

async function expectPlanned(plan: { command: string; executed: boolean; output: string; argv: string[][] }) {
  expect(plan.executed).toBe(false);
  expect(plan.output).toContain(plan.command);
  expect(plan.output).toContain(HOST_UPDATE_HINT);
  let calls = 0;
  const result = await applyHostPlan(plan, async () => {
    calls += 1;
    return 'ran';
  });
  expect(calls).toBe(0);
  expect(result.executed).toBe(false);
  expect(result.output).toContain(HOST_UPDATE_HINT);
}

describe('host panel planners', () => {
  it('plans gated actions when both flags are unset and does not run them', async () => {
    expect(currentHostUpdateAllowed(undefined, undefined)).toBe(false);
    const allow = false;
    await expectPlanned(planPackageAction('install', 'curl', allow));
    await expectPlanned(planPackageAction('remove', 'curl', allow));
    await expectPlanned(planHold('hold', 'curl', allow));
    await expectPlanned(planInterface('add', 'eth0', '10.1.0.5/24', ifaces, allow));
    await expectPlanned(planRoute('add', 'default', '10.1.0.1', 'eth0', ifaces, allow));
    await expectPlanned(planPartition('/dev/sda', '1', allow));
    await expectPlanned(planService('restart', 'nginx.service', allow));
    await expectPlanned(planFullUpgrade(allow));
    expect(planPackageAction('install', 'curl', allow).command).toBe(
      'apt-get -y -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold install curl',
    );
    expect(planFullUpgrade(allow).command).toBe(
      'apt-get update\napt-get -y -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold full-upgrade',
    );
    expect(planFullUpgrade(allow).logFile).toBeUndefined();
  });

  it('stays planned when the host flag is off even if product update is on', async () => {
    expect(currentHostUpdateAllowed('1', '0')).toBe(false);
    await expectPlanned(planPackageAction('install', 'curl', currentHostUpdateAllowed('1', '0')));
    await expectPlanned(planFullUpgrade(currentHostUpdateAllowed('1', 'false')));
  });

  it('runs gated actions when the host flag is on even if product update is off', async () => {
    expect(currentHostUpdateAllowed(undefined, '1')).toBe(true);
    const plan = planPackageAction('remove', 'curl', currentHostUpdateAllowed('0', '1'));
    expect(plan.executed).toBe(true);
    let argv: string[] | undefined;
    const result = await applyHostPlan(plan, async (next) => {
      argv = next;
      return 'removed';
    });
    expect(argv?.[0]).toBe('apt-get');
    expect(argv).toContain('remove');
    expect(argv).toContain('curl');
    expect(result.executed).toBe(true);
    expect(result.output).toBe('removed');
    const upgrade = planFullUpgrade(true);
    expect(upgrade.executed).toBe(true);
    expect(upgrade.logFile).toBe(HOST_UPGRADE_LOG);
  });

  it('refreshes package lists and cleans the cache while the gate is closed', async () => {
    const update = planAptUpdate();
    const clean = planAptClean();
    expect(update.executed).toBe(true);
    expect(update.command).toBe('apt-get update');
    expect(clean.executed).toBe(true);
    expect(clean.command).toBe('apt-get clean');
    let calls = 0;
    await applyHostPlan(update, async () => {
      calls += 1;
      return 'hit';
    });
    await applyHostPlan(clean, async () => {
      calls += 1;
      return 'cleaned';
    });
    expect(calls).toBe(2);
  });

  it('simulates pending updates and parses history without spawning', () => {
    expect(APT_SIMULATE_ARGV).toContain('-s');
    expect(APT_SIMULATE_ARGV).toContain('Debug::NoLocking=true');
    expect(APT_SIMULATE_ARGV).not.toContain('update');
    expect(APT_SIMULATE_ARGV).not.toContain('install');
    const pending = parseAptPending(
      'Inst nginx [1.24.0-1] (1.24.0-2 Ubuntu:22.04/jammy-updates [amd64])\nConf nginx (1.24.0-2 Ubuntu:22.04/jammy-updates [amd64])\n',
    );
    expect(pending).toEqual([{ name: 'nginx', installed: '1.24.0-1', candidate: '1.24.0-2' }]);
    const history = parseAptHistory(
      [
        'Start-Date: 2026-12-01  10:00:00',
        'Commandline: apt-get install nginx',
        'Install: nginx:amd64 (1.24.0-1)',
        'End-Date: 2026-12-01  10:01:00',
        '',
        'Start-Date: 2026-12-02  11:00:00',
        'Commandline: apt-get upgrade',
        'Upgrade: curl:amd64 (7.81.0, 7.81.1)',
        'Remove: oldpkg:amd64 (1.0)',
        'End-Date: 2026-12-02  11:05:00',
      ].join('\n'),
    );
    expect(history).toHaveLength(2);
    expect(history[0].commandline).toBe('apt-get upgrade');
    expect(history[0].upgrade).toContain('curl');
    expect(history[1].install).toContain('nginx');
    expect(history[0].commandline).not.toContain('spawn');
  });

  it('rejects package names that are not a single package token', () => {
    expect(() => planPackageAction('install', 'curl wget', true)).toThrow(/package name/);
    expect(() => planPackageAction('install', 'curl;id', true)).toThrow(/package name/);
    expect(() => planPackageAction('install', 'curl*', true)).toThrow(/package name/);
    expect(() => planPackageAction('remove', 'docker.io', true)).toThrow(/refusing to remove docker.io/);
    expect(() => planPackageAction('remove', 'containerd.io', true)).toThrow(/refusing to remove containerd.io/);
    expect(planPackageAction('install', 'docker.io', true).executed).toBe(true);
  });

  it('rejects a bad interface or route before any command runs', () => {
    expect(() => planInterface('add', 'lo', '10.0.0.1/32', ['lo', 'eth0'], true)).toThrow(/interface/);
    expect(() => planInterface('add', 'wlan0', '10.0.0.1/32', ifaces, true)).toThrow(/interface/);
    expect(() => planInterface('add', 'eth0', '10.0.0.1/32 extra', ifaces, true)).toThrow(/cidr/);
    expect(() => planInterface('add', 'eth0;rm', '10.0.0.1/32', ifaces, true)).toThrow(/interface/);
    expect(() => planRoute('add', 'anywhere', '10.0.0.1', undefined, ifaces, true)).toThrow(/destination/);
    expect(() => planRoute('add', 'default', '10.0.0.1 extra', undefined, ifaces, true)).toThrow(/via/);
    expect(planRoute('del', '10.2.0.0/16', '10.1.0.1', undefined, ifaces, true).command).toBe(
      'ip route del 10.2.0.0/16 via 10.1.0.1',
    );
  });

  it('rejects disks and commands that would delete, shrink, format, or wipe', () => {
    expect(() => planPartition('/dev/mapper/data', '1', true)).toThrow(/disk/);
    expect(() => planPartition('/dev/sda', 'nope', true)).toThrow(/partition/);
    expect(() => planPartition('/dev/sda', '1', true, 'rm')).toThrow(/grow/);
    expect(planPartition('/dev/nvme0n1', 2, true).command).toBe('growpart /dev/nvme0n1 2');
    expect(() => assertDiskCommandAllowed('docker volume rm nginx-warden-postgres-data')).toThrow(/Postgres/);
    expect(() => assertDiskCommandAllowed('docker volume prune')).toThrow(/Postgres/);
    expect(() => assertDiskCommandAllowed('growpart /dev/sda nginx-warden-postgres-18-data')).toThrow(/Postgres/);
    expect(() => assertDiskCommandAllowed('rm proj_postgres_data')).toThrow(/Postgres/);
    expect(() => assertDiskCommandAllowed('parted /dev/sda rm 1')).toThrow(/delete/);
    expect(() => assertDiskCommandAllowed('mkfs.ext4 /dev/sda1')).toThrow(/wipe/);
    expect(() => assertDiskCommandAllowed('wipefs -a /dev/sda1')).toThrow(/wipe/);
    expect(() => assertDiskCommandAllowed('dd if=/dev/zero of=/dev/sda')).toThrow(/wipe/);
  });

  it('rejects service names outside the pattern and console stop or restart', () => {
    expect(() => planService('restart', 'nginx', true)).toThrow(/unit name/);
    expect(() => planService('start', 'foo.timer', true)).toThrow(/unit name/);
    expect(() => planService('stop', 'nginx-warden-backend.service', true)).toThrow(/refusing to stop/);
    expect(() => planService('restart', 'docker.service', true)).toThrow(/refusing to restart/);
    expect(() => planService('restart', 'nginx-warden-frontend.service', true)).toThrow(/refusing to restart/);
    expect(() => planService('stop', 'containerd.service', true)).toThrow(/refusing to stop/);
    expect(() => planService('start', 'reboot.service', true)).toThrow(/reboot or shutdown/);
    expect(() => planService('restart', 'poweroff.service', false)).toThrow(/reboot or shutdown/);
    expect(planService('start', 'nginx-warden-backend.service', true).executed).toBe(true);
    expect(planService('start', 'nginx-warden-backend.service', true).command).toBe('systemctl start nginx-warden-backend.service');
  });

  it('keeps a queued full upgrade unfinished until this run marker appears', () => {
    const plan = planFullUpgrade(true);
    const runId = 'nginx-warden-full-upgrade-20';
    const queued = scheduledUpgradeResult(plan, runId);
    expect(queued.executed).toBe(false);
    expect(queued.scheduled).toBe(true);
    expect(queued.runId).toBe(runId);
    expect(queued.output).toContain('scheduled');
    const previous = `${upgradeRunMarker('nginx-warden-full-upgrade-19', 'done')}\n`;
    const current = `${previous}${upgradeRunMarker(runId, 'start')}\napt-get update\n`;
    expect(upgradeLogFinished(current, runId)).toBe(false);
    expect(upgradeLogFinished(`${current}${upgradeRunMarker(runId, 'done')}\n`, runId)).toBe(true);
    expect(upgradeLogFinished(previous, runId)).toBe(false);
    expect(upgradeLogFinished('=== done ===\n', runId)).toBe(false);
    const failed = `${current}${upgradeFailureMarker(runId, 100)}\n`;
    expect(upgradeLogFinished(failed, runId)).toBe(false);
    expect(upgradeLogOutcome(failed, runId)).toEqual({ state: 'failed', exitCode: 100 });
    expect(upgradeLogOutcome(`${current}${upgradeRunMarker(runId, 'done')}\n`, runId)).toEqual({ state: 'done', exitCode: null });
    expect(upgradeLogOutcome(`${upgradeFailureMarker('nginx-warden-full-upgrade-19', 1)}\n${current}`, runId)).toEqual({
      state: 'running',
      exitCode: null,
    });
  });

  it('reads lsblk mountpoints and fstype from stdout only', () => {
    expect(LSBLK_ARGV.join(' ')).toContain('FSTYPE');
    expect(LSBLK_ARGV.join(' ')).toContain('MOUNTPOINTS');
    const stdout = JSON.stringify({
      blockdevices: [
        {
          name: 'sda',
          size: '1000',
          type: 'disk',
          fstype: null,
          mountpoints: [null],
          children: [
            { name: 'sda1', size: 500, type: 'part', fstype: 'ext4', mountpoints: ['/'] },
          ],
        },
      ],
    });
    expect(() => parseLsblk(`${stdout}\nlsblk: warning`)).toThrow();
    const [disk] = parseLsblk(stdout);
    expect(disk.children[0].fstype).toBe('ext4');
    expect(disk.children[0].mountpoint).toBe('/');
    expect(disk.mountpoint).toBeNull();
  });

  it('collects IPv6 routes beside IPv4 and ignores stderr', () => {
    expect(IP_ROUTE6_ARGV).toEqual(['ip', '-json', '-6', 'route']);
    const v4 = JSON.stringify([{ dst: 'default', gateway: '10.0.0.1', dev: 'eth0', protocol: 'dhcp' }]);
    const v6 = JSON.stringify([{ dst: 'default', gateway: '2001:db8::1', dev: 'eth0', protocol: 'ra' }]);
    expect(() => parseIpRoutes(`${v6}\nwarning`)).toThrow();
    const routes = parseIpRoutesCombined(v4, v6);
    expect(routes.map((row) => row.via)).toEqual(['10.0.0.1', '2001:db8::1']);
  });
});
