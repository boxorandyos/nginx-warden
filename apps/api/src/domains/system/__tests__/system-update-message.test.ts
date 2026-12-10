import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Response } from 'express';

const { runGithubUpdateAndInstallScript, runNodeReloadScript } = vi.hoisted(() => ({
  runGithubUpdateAndInstallScript: vi.fn(),
  runNodeReloadScript: vi.fn(),
}));

vi.mock('../system-update.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../system-update.service')>();
  return {
    ...actual,
    runGithubUpdateAndInstallScript,
    runNodeReloadScript,
    runPackageUpdateScript: vi.fn(),
    readSystemUpdateLogTail: vi.fn(),
  };
});

vi.mock('../../../config', () => ({
  config: {
    cors: { origin: ['http://localhost:8088'] },
    database: { url: 'postgres://test' },
  },
}));

vi.mock('../../../config/database', () => ({
  default: {},
}));

vi.mock('../../../utils/logger', () => ({
  default: {
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  },
}));

import { runNodeReload, runSystemUpdate } from '../system-config.controller';

function mockRes(): Response & { json: ReturnType<typeof vi.fn>; status: ReturnType<typeof vi.fn> } {
  const json = vi.fn();
  const status = vi.fn().mockReturnThis();
  return { json, status } as unknown as Response & {
    json: ReturnType<typeof vi.fn>;
    status: ReturnType<typeof vi.fn>;
  };
}

describe('runSystemUpdate message', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('says the update was not run when it stays planned', async () => {
    const data = {
      output: 'planned: scripts/apply-update-from-remote.sh (set WARDEN_ALLOW_HOST_UPDATE=1 to run it)',
      scheduled: false,
      logFile: '/var/log/nginx-warden-ui-update.log',
    };
    runGithubUpdateAndInstallScript.mockResolvedValue(data);

    const res = mockRes();
    await runSystemUpdate({ user: { userId: 'admin' } } as never, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({
      success: true,
      data,
      message: 'System update was not run; it is only planned',
    });
    expect(res.json.mock.calls[0][0].message).not.toMatch(/scheduled|completed/i);
  });

  it('says the update was scheduled only after a host run is started', async () => {
    const data = {
      output: 'Update scheduled as a transient systemd unit.',
      scheduled: true,
      logFile: '/var/log/nginx-warden-ui-update.log',
    };
    runGithubUpdateAndInstallScript.mockResolvedValue(data);

    const res = mockRes();
    await runSystemUpdate({ user: { userId: 'admin' } } as never, res);

    expect(res.json).toHaveBeenCalledWith({
      success: true,
      data,
      message: 'System update scheduled',
    });
  });
});

describe('runNodeReload message', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('says the reload was not run when it stays planned', async () => {
    const data = {
      output: 'planned: scripts/update.sh (set WARDEN_ALLOW_HOST_UPDATE=1 to run it)',
      scheduled: false,
      logFile: '/var/log/nginx-warden-ui-update.log',
    };
    runNodeReloadScript.mockResolvedValue(data);

    const res = mockRes();
    await runNodeReload({ user: { userId: 'admin' } } as never, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({
      success: true,
      data,
      message: 'Node reload was not run; it is only planned',
    });
    expect(res.json.mock.calls[0][0].message).not.toMatch(/scheduled|completed/i);
  });

  it('says the reload was scheduled only after update.sh is started', async () => {
    const data = {
      output: 'Node reload scheduled as a transient systemd unit.',
      scheduled: true,
      logFile: '/var/log/nginx-warden-ui-update.log',
    };
    runNodeReloadScript.mockResolvedValue(data);

    const res = mockRes();
    await runNodeReload({ user: { userId: 'admin' } } as never, res);

    expect(res.json).toHaveBeenCalledWith({
      success: true,
      data,
      message: 'Node reload scheduled',
    });
  });

  it('does not say the reload was planned when the Node major cannot run this API', async () => {
    const data = {
      output: 'refused: scripts/update.sh (Node 24 on disk is not a major this API can run)',
      scheduled: false,
      refused: true,
      reloadSkip: 'unsupported',
      logFile: '/var/log/nginx-warden-ui-update.log',
    };
    runNodeReloadScript.mockResolvedValue(data);

    const res = mockRes();
    await runNodeReload({ user: { userId: 'admin' } } as never, res);

    expect(res.json).toHaveBeenCalledWith({
      success: true,
      data,
      message: 'Node reload was not run; the Node major on disk is not one this API can run',
    });
    expect(res.json.mock.calls[0][0].message).not.toMatch(/scheduled|completed|planned/i);
  });

  it('does not use the cannot-run message for a finished move or an unreadable binary', async () => {
    const finished = {
      output: 'skipped: scripts/update.sh (the API process already matches the Node major on disk)',
      scheduled: false,
      refused: false,
      reloadSkip: 'current' as const,
      logFile: '/var/log/nginx-warden-ui-update.log',
    };
    runNodeReloadScript.mockResolvedValue(finished);
    const finishedRes = mockRes();
    await runNodeReload({ user: { userId: 'admin' } } as never, finishedRes);
    expect(finishedRes.json.mock.calls[0][0].message).toBe(
      'Node reload was not run; the API process already matches the Node major on disk',
    );
    expect(finishedRes.json.mock.calls[0][0].message).not.toMatch(/not a major|cannot run/i);

    const unreadable = {
      output: 'skipped: scripts/update.sh (the Node binary on disk could not be read)',
      scheduled: false,
      refused: false,
      reloadSkip: 'unreadable' as const,
      logFile: '/var/log/nginx-warden-ui-update.log',
    };
    runNodeReloadScript.mockResolvedValue(unreadable);
    const unreadableRes = mockRes();
    await runNodeReload({ user: { userId: 'admin' } } as never, unreadableRes);
    expect(unreadableRes.json.mock.calls[0][0].message).toBe(
      'Node reload was not run; the Node binary on disk could not be read',
    );
    expect(unreadableRes.json.mock.calls[0][0].message).not.toMatch(/not a major|cannot run/i);
  });
});
