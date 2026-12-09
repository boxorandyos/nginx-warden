/**
 * Alert upstream probes. Only HTTP and HTTPS are checked with curl.
 * Other protocols are skipped so a failed http:// request cannot mark them down.
 */

const HOST_RE = /^[A-Za-z0-9._:-]+$/;

export type ProbeVerdict = 'up' | 'down' | 'unknown';

export interface UpstreamProbeTarget {
  protocol: 'http' | 'https';
  url: string;
}

export function upstreamProbeTarget(upstream: {
  host: string;
  port: number;
  protocol?: string | null;
}): UpstreamProbeTarget | null {
  const protocol = (upstream.protocol || 'http').toLowerCase();
  if (protocol !== 'http' && protocol !== 'https') return null;

  const host = (upstream.host || '').trim();
  const port = Number(upstream.port);
  if (!HOST_RE.test(host) || host.includes('..')) return null;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;

  return {
    protocol,
    url: `${protocol}://${host}:${port}/`,
  };
}

/**
 * Map curl -w %{http_code} output to up/down.
 * Non-numeric output is unknown (not down). HTTP 000 and 5xx are down.
 * 2xx–4xx means the process answered.
 */
export function classifyHttpStatus(raw: string | null | undefined): ProbeVerdict {
  const text = (raw || '').trim();
  if (!/^\d{3}$/.test(text)) return 'unknown';
  const code = parseInt(text, 10);
  if (code >= 200 && code < 500) return 'up';
  if (code === 0 || code >= 500) return 'down';
  return 'unknown';
}

export async function mapPool<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Math.max(1, Math.min(limit, items.length));

  async function worker(): Promise<void> {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await fn(items[index]);
    }
  }

  if (items.length === 0) return results;
  await Promise.all(Array.from({ length: workers }, () => worker()));
  return results;
}
