/** Port the console copy publishes on 127.0.0.1. scripts/upgrade-postgres.sh uses the same default. */
export const POSTGRES_COPY_PORT = 15440;

export function pointDatabaseUrl(url: string, port: number): string {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Postgres port is invalid');
  }
  const scheme = url.match(/^(postgres(?:ql)?:\/\/)/i);
  if (!scheme) {
    throw new Error('DATABASE_URL must be a postgres URL');
  }
  const rest = url.slice(scheme[1].length);
  const at = rest.lastIndexOf('@');
  if (at <= 0) {
    throw new Error('DATABASE_URL is missing a host');
  }
  const userinfo = rest.slice(0, at);
  const hostAndRest = rest.slice(at + 1);
  if (!hostAndRest) {
    throw new Error('DATABASE_URL is missing a host');
  }
  return `${scheme[1]}${userinfo}@${replacePort(hostAndRest, port)}`;
}

function replacePort(hostAndRest: string, port: number): string {
  if (hostAndRest.startsWith('[')) {
    const end = hostAndRest.indexOf(']');
    if (end < 1) throw new Error('DATABASE_URL host could not be read');
    const host = hostAndRest.slice(0, end + 1);
    const tail = hostAndRest.slice(end + 1).replace(/^:\d+/, '');
    return `${host}:${port}${tail}`;
  }
  const match = hostAndRest.match(/^([^/:?#]+)(?::\d+)?([\s\S]*)$/);
  if (!match?.[1]) throw new Error('DATABASE_URL host could not be read');
  return `${match[1]}:${port}${match[2]}`;
}

/** Rewrite only DATABASE_URL's port. Every other line, including secrets, is kept as written. */
export function pointEnvDatabaseUrl(contents: string, port: number): string {
  let found = false;
  const next = contents.split('\n').map((line) => {
    const cr = line.endsWith('\r') ? '\r' : '';
    const bare = cr ? line.slice(0, -1) : line;
    if (bare.trimStart().startsWith('#')) return line;
    const match = bare.match(/^(\s*(?:export\s+)?DATABASE_URL\s*=\s*)(.*)$/);
    if (!match) return line;
    found = true;
    const raw = match[2].trim();
    const quoted = raw.match(/^(['"])([\s\S]*)\1$/);
    const value = quoted ? quoted[2] : raw;
    const updated = pointDatabaseUrl(value, port);
    const rendered = quoted ? `${quoted[1]}${updated}${quoted[1]}` : updated;
    return `${match[1]}${rendered}${cr}`;
  });
  if (!found) {
    throw new Error('DATABASE_URL is missing from apps/api/.env');
  }
  return next.join('\n');
}

/** Port of the first uncommented DATABASE_URL, or null when the line is missing or not a postgres URL. */
export function databaseUrlPort(contents: string): number | null {
  for (const line of contents.split('\n')) {
    const bare = line.endsWith('\r') ? line.slice(0, -1) : line;
    if (bare.trimStart().startsWith('#')) continue;
    const match = bare.match(/^\s*(?:export\s+)?DATABASE_URL\s*=\s*(.*)$/);
    if (!match) continue;
    const raw = match[1].trim();
    const quoted = raw.match(/^(['"])([\s\S]*)\1$/);
    return portOfDatabaseUrl(quoted ? quoted[2] : raw);
  }
  return null;
}

function portOfDatabaseUrl(url: string): number | null {
  const scheme = url.match(/^(postgres(?:ql)?:\/\/)/i);
  if (!scheme) return null;
  const rest = url.slice(scheme[1].length);
  const at = rest.lastIndexOf('@');
  if (at <= 0) return null;
  const hostAndRest = rest.slice(at + 1);
  if (hostAndRest.startsWith('[')) {
    const end = hostAndRest.indexOf(']');
    if (end < 1) return null;
    const port = hostAndRest.slice(end + 1).match(/^:(\d+)/);
    return port ? Number(port[1]) : null;
  }
  const match = hostAndRest.match(/^[^/:?#]+(?::(\d+))?/);
  return match?.[1] ? Number(match[1]) : null;
}

export function copyFailureDetail(stderr: string, envText?: string | null): string {
  const lines = stderr.split('\n').map((line) => line.trim()).filter(Boolean);
  const clipped = lines.slice(-4).join(' ').replace(/postgres(?:ql)?:\/\/\S+/gi, 'postgresql://…').slice(0, 500);
  const extra = clipped ? ` ${clipped}` : '';
  const kept = `The original volume was kept.${extra}`;
  const port = envText ? databaseUrlPort(envText) : null;
  if (port === POSTGRES_COPY_PORT) {
    return `The Postgres copy failed. DATABASE_URL in apps/api/.env already uses port ${POSTGRES_COPY_PORT}. This attempt did not edit it and did not restart the API. ${kept}`;
  }
  if (port !== null) {
    return `The Postgres copy failed. DATABASE_URL was not changed and the API was not restarted. ${kept}`;
  }
  return `The Postgres copy failed. This attempt did not edit apps/api/.env and did not restart the API. ${kept}`;
}

export function postgresSuccessDetail(port: number): string {
  return `Copied Postgres to 18 on 127.0.0.1:${port}. DATABASE_URL in apps/api/.env now uses that port. The API is restarting so it uses the copy. The original volume was kept.`;
}

/** Restart outside the API cgroup so systemctl can stop this process after the response is sent. */
export function apiRestartInvocation(unitName: string, now = Date.now()): { command: string; args: string[] } {
  const unit = unitName.replace(/\.service$/i, '');
  if (!/^[a-zA-Z0-9_.@-]+$/.test(unit)) {
    throw new Error('Invalid BACKEND_SYSTEMD_UNIT');
  }
  return {
    command: 'systemd-run',
    args: [
      '--collect',
      '--no-block',
      `--unit=nginx-warden-postgres-restart-${now}`,
      'bash',
      '-c',
      `sleep 2; systemctl restart ${unit}.service`,
    ],
  };
}
