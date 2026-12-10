import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Response } from 'express';

const { runGithubUpdateAndInstallScript } = vi.hoisted(() => ({
  runGithubUpdateAndInstallScript: vi.fn(),
}));

vi.mock('../system-update.service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../system-update.service')>();
  return {
    ...actual,
    runGithubUpdateAndInstallScript,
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

import { runSystemUpdate } from '../system-config.controller';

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
