import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  apiRestartInvocation,
  copyFailureDetail,
  pointDatabaseUrl,
  pointEnvDatabaseUrl,
  POSTGRES_COPY_PORT,
} from '../postgres-handoff';

const SECRET = 'p%40ss:w0rd';
const ENV = [
  '# Database Configuration',
  `DATABASE_URL="postgresql://nginx_warden_user:${SECRET}@localhost:5432/nginx_warden_db?schema=public"`,
  '',
  'JWT_ACCESS_SECRET=access-secret',
  'JWT_REFRESH_SECRET=refresh-secret',
  'SESSION_SECRET=session-secret',
  'SMTP_PASS=mail-secret-5432',
  '# DATABASE_URL="postgresql://ignored:ignored@localhost:5432/ignored"',
  'PORT=3001',
  '',
].join('\n');

describe('postgres handoff', () => {
  it('changes only the database port and keeps the password', () => {
    const next = pointEnvDatabaseUrl(ENV, POSTGRES_COPY_PORT);
    expect(next).toContain(`DATABASE_URL="postgresql://nginx_warden_user:${SECRET}@localhost:${POSTGRES_COPY_PORT}/nginx_warden_db?schema=public"`);
    expect(next).not.toContain('@localhost:5432/nginx_warden_db');
    for (const line of ['JWT_ACCESS_SECRET=access-secret', 'JWT_REFRESH_SECRET=refresh-secret', 'SESSION_SECRET=session-secret', 'SMTP_PASS=mail-secret-5432', 'PORT=3001']) {
      expect(next).toContain(line);
    }
    expect(next).toContain('# DATABASE_URL="postgresql://ignored:ignored@localhost:5432/ignored"');
    expect(next.split('\n')).toHaveLength(ENV.split('\n').length);
  });

  it('keeps an unquoted userinfo and adds a port when one was missing', () => {
    expect(pointDatabaseUrl(`postgresql://user:${SECRET}@127.0.0.1/nginx_warden_db`, 15440)).toBe(
      `postgresql://user:${SECRET}@127.0.0.1:15440/nginx_warden_db`,
    );
    expect(pointDatabaseUrl('postgres://user:s3cret@[::1]:5432/db?schema=public', 15440)).toBe(
      'postgres://user:s3cret@[::1]:15440/db?schema=public',
    );
  });

  it('refuses to rewrite a file that has no database url', () => {
    expect(() => pointEnvDatabaseUrl('JWT_ACCESS_SECRET=keep\n', 15440)).toThrow(/DATABASE_URL is missing/);
  });

  it('redacts a connection string in a failed copy message', () => {
    const stillOriginal = `DATABASE_URL="postgresql://user:${SECRET}@localhost:5432/nginx_warden_db"\nJWT_ACCESS_SECRET=access-secret\n`;
    const detail = copyFailureDetail(`Container already exists.\npostgresql://user:${SECRET}@localhost:5432/db`, stillOriginal);
    expect(detail).toContain('original volume was kept');
    expect(detail).toContain('DATABASE_URL was not changed');
    expect(detail).not.toContain(SECRET);
    expect(detail).toContain('postgresql://…');
  });

  it('does not claim the env file is unchanged when it already points at the copy', () => {
    const already = `DATABASE_URL="postgresql://user:${SECRET}@localhost:${POSTGRES_COPY_PORT}/nginx_warden_db"\nSESSION_SECRET=session-secret\n`;
    const detail = copyFailureDetail('Container nginx-warden-postgres-18 already exists.', already);
    expect(detail).toContain(`already uses port ${POSTGRES_COPY_PORT}`);
    expect(detail).toContain('did not edit it');
    expect(detail).toContain('did not restart the API');
    expect(detail).not.toContain('was not changed');
    expect(detail).not.toContain(SECRET);
    expect(copyFailureDetail('pg_restore failed.')).not.toContain('was not changed');
  });

  it('schedules the API restart outside this process', () => {
    const invocation = apiRestartInvocation('nginx-warden-backend.service', 42);
    expect(invocation.command).toBe('systemd-run');
    expect(invocation.args).toContain('--no-block');
    expect(invocation.args.at(-1)).toBe('sleep 2; systemctl restart nginx-warden-backend.service');
    expect(invocation.args.join(' ')).not.toContain('DATABASE_URL');
    expect(() => apiRestartInvocation('unit name', 1)).toThrow(/BACKEND_SYSTEMD_UNIT/);
  });

  it('does not delete the live postgres volume', () => {
    const script = fs.readFileSync(path.resolve(__dirname, '../../../../../../scripts/upgrade-postgres.sh'), 'utf8');
    expect(script).not.toContain('docker volume rm');
    expect(script).not.toContain('docker volume remove');
    expect(script).not.toMatch(/docker\s+rm/);
    expect(script).toContain('its volume was kept');
  });
});
