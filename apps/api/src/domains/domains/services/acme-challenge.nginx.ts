import { PATHS } from '../../../shared/constants/paths.constants';
import { normalizeLocationPath } from './custom-locations.util';

/**
 * HTTP-01 token files written by acme.sh (`-w` webroot).
 *
 * These locations must answer with that small text file. Do not proxy them:
 * Let's Encrypt rejects an upstream page as "Invalid response", or
 * "reader size limit exceeded" when the body is large.
 *
 * `^~` wins over regex locations. A server-level `return` still runs before
 * any location is chosen, so HTTP→HTTPS redirects belong inside `location /`.
 */
export function acmeChallengeLocationBlock(): string {
  return `    location ^~ /.well-known/acme-challenge/ {
        default_type "text/plain";
        root ${PATHS.WEBROOT};
        try_files $uri =404;
        allow all;
    }

    location = /.well-known/acme-challenge/ {
        default_type "text/plain";
        return 404;
    }`;
}

/**
 * True when a custom location would take the HTTP-01 path away from
 * {@link acmeChallengeLocationBlock}.
 *
 * Prefix locations and exact `=` locations both qualify. An exact match
 * outranks `^~`, so `=/.well-known/acme-challenge/` either duplicates the
 * challenge location (`nginx -t` fails) or proxies that URL.
 * Regex locations are left alone: `^~` still wins over them.
 */
export function isAcmeHttp01Location(raw: string): boolean {
  const trimmed = (raw || '').trim();
  if (!trimmed || trimmed.startsWith('~')) {
    return false;
  }
  let path = trimmed;
  if (path.startsWith('=')) {
    path = path.slice(1).trim();
    if (
      (path.startsWith('"') && path.endsWith('"')) ||
      (path.startsWith("'") && path.endsWith("'"))
    ) {
      path = path.slice(1, -1).trim();
    }
  }
  const normalized = normalizeLocationPath(path);
  return (
    normalized === '/.well-known/acme-challenge' ||
    normalized.startsWith('/.well-known/acme-challenge/')
  );
}

/** Snippet form of {@link acmeChallengeLocationBlock} for manual includes. */
export function acmeChallengeSnippet(): string {
  return `# ACME HTTP-01 (Let's Encrypt / ZeroSSL webroot)
# Include inside a server block. Do not add a server-level return in that
# server: nginx runs it before location matching and the challenge is never served.

${acmeChallengeLocationBlock()}
`;
}
