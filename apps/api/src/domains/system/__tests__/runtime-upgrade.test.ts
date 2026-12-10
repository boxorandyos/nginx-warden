import { afterEach, describe, expect, it } from 'vitest';
import { POSTGRES_COPY_PORT } from '../postgres-handoff';
import { scheduleRuntimeUpgrade, type RuntimeUpgradeOps } from '../runtime.service';

const ENV = [
  'DATABASE_URL="postgresql://nginx_warden_user:s3cret@localhost:5432/nginx_warden_db?schema=public"',
  'JWT_ACCESS_SECRET=access-secret',
  'SESSION_SECRET=session-secret',
].join('\n');

function ops(overrides: Partial<RuntimeUpgradeOps> = {}): RuntimeUpgradeOps & {
  calls: string[];
  written: string | null;
} {
  const calls: string[] = [];
  const state: { written: string | null } = { written: null };
  const base: RuntimeUpgradeOps = {
    root: () => '/opt/nginx-warden',
    scriptExists: () => true,
    startDetached: async () => {
      calls.push('startDetached');
    },
    runPostgresCopy: async () => {
      calls.push('runPostgresCopy');
      return { code: 0, stderr: '' };
    },
    readEnv: () => {
      calls.push('readEnv');
      return ENV;
    },
    writeEnv: (_envPath, contents) => {
      calls.push('writeEnv');
      state.written = contents;
    },
    restartApi: async () => {
      calls.push('restartApi');
    },
  };
  const merged = { ...base, ...overrides, calls, get written() { return state.written; } };
  return merged;
}

const previous = {
  product: process.env.ENABLE_WEB_SYSTEM_UPDATE,
  host: process.env.WARDEN_ALLOW_HOST_UPDATE,
};

afterEach(() => {
  restore('ENABLE_WEB_SYSTEM_UPDATE', previous.product);
  restore('WARDEN_ALLOW_HOST_UPDATE', previous.host);
});

function restore(key: string, value: string | undefined) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

function allow(product: string | undefined, host: string | undefined) {
  restore('ENABLE_WEB_SYSTEM_UPDATE', product);
  restore('WARDEN_ALLOW_HOST_UPDATE', host);
}

describe('scheduleRuntimeUpgrade postgres handoff', () => {
  it('does not change the env or restart when the move is only planned', async () => {
    allow(undefined, undefined);
    const planned = ops();
    const result = await scheduleRuntimeUpgrade('postgres', planned);
    expect(result.executed).toBe(false);
    expect(result.databaseUrlUpdated).toBe(false);
    expect(result.apiRestarted).toBe(false);
    expect(result.detail).toContain('upgrade-postgres.sh 18 --port 15440');
    expect(result.detail).toContain('DATABASE_URL was not changed');
    expect(planned.calls).toEqual([]);

    allow('1', '0');
    const planOnly = ops();
    const held = await scheduleRuntimeUpgrade('postgres', planOnly);
    expect(held.executed).toBe(false);
    expect(held.detail).toContain('API was not restarted');
    expect(planOnly.calls).toEqual([]);
  });

  it('points DATABASE_URL at the copy and restarts after a successful copy', async () => {
    allow('1', undefined);
    const io = ops();
    const result = await scheduleRuntimeUpgrade('postgres', io);
    expect(result).toMatchObject({
      component: 'postgres',
      executed: true,
      databaseUrlUpdated: true,
      apiRestarted: true,
    });
    expect(result.detail).toContain(`127.0.0.1:${POSTGRES_COPY_PORT}`);
    expect(result.detail).toContain('original volume was kept');
    expect(result.detail).not.toContain('s3cret');
    expect(io.calls).toEqual(['runPostgresCopy', 'readEnv', 'writeEnv', 'restartApi']);
    expect(io.written).toContain(`@localhost:${POSTGRES_COPY_PORT}/nginx_warden_db`);
    expect(io.written).toContain('nginx_warden_user:s3cret');
    expect(io.written).toContain('JWT_ACCESS_SECRET=access-secret');
    expect(io.written).toContain('SESSION_SECRET=session-secret');
    expect(io.written).not.toContain(':5432/');
  });

  it('leaves the env file alone when the copy fails', async () => {
    allow(undefined, '1');
    const io = ops({
      runPostgresCopy: async () => ({ code: 1, stderr: 'pg_restore failed.\npostgresql://user:s3cret@localhost:5432/db' }),
    });
    await expect(scheduleRuntimeUpgrade('postgres', io)).rejects.toThrow(
      /The Postgres copy failed\. DATABASE_URL was not changed and the API was not restarted\. The original volume was kept\. pg_restore failed\. postgresql:\/\/…$/,
    );
    expect(io.written).toBeNull();
  });

  it('does not claim the env is unchanged when a later copy fails after a handoff', async () => {
    allow('1', '1');
    const handedOff = ENV.replace(':5432/', `:${POSTGRES_COPY_PORT}/`);
    const io = ops({
      readEnv: () => handedOff,
      runPostgresCopy: async () => ({ code: 1, stderr: 'Container nginx-warden-postgres-18 already exists.' }),
    });
    let message = '';
    try {
      await scheduleRuntimeUpgrade('postgres', io);
    } catch (error) {
      message = error instanceof Error ? error.message : '';
    }
    expect(message).toContain(`already uses port ${POSTGRES_COPY_PORT}`);
    expect(message).toContain('did not edit it');
    expect(message).not.toContain('was not changed');
    expect(message).not.toContain('s3cret');
    expect(io.written).toBeNull();
  });

  it('does not restart when DATABASE_URL cannot be rewritten', async () => {
    allow('1', '1');
    const io = ops({ readEnv: () => 'JWT_ACCESS_SECRET=access-secret\n' });
    await expect(scheduleRuntimeUpgrade('postgres', io)).rejects.toThrow(/API was not restarted/);
    expect(io.written).toBeNull();
    expect(io.calls).not.toContain('restartApi');
  });

  it('reports a written env when the restart cannot be scheduled', async () => {
    allow('1', undefined);
    const io = ops({
      restartApi: async () => {
        throw new Error('systemd-run missing');
      },
    });
    await expect(scheduleRuntimeUpgrade('postgres', io)).rejects.toThrow(/now uses port 15440/);
    expect(io.written).toContain(':15440/');
    expect(io.written).toContain('SESSION_SECRET=session-secret');
  });

  it('does not touch the database env for a node move', async () => {
    allow('1', undefined);
    const io = ops();
    const result = await scheduleRuntimeUpgrade('node', io);
    expect(result.executed).toBe(true);
    expect(result.databaseUrlUpdated).toBe(false);
    expect(result.apiRestarted).toBe(false);
    expect(io.calls).toEqual(['startDetached']);
    expect(io.written).toBeNull();
  });
});
