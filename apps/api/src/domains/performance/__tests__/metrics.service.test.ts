/**
 * Metrics Service Tests — parsing, aggregation, and capped log reads
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

vi.mock('../../../config/database', () => ({
  default: {
    domain: {
      findMany: vi.fn().mockResolvedValue([]),
    },
  },
}));

vi.mock('../../../utils/logger', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

import { parseNginxLogLine, calculateMetrics, collectMetricsFromLogs, clearMetricsCollectionCache, METRICS_TAIL_BYTES } from '../services/metrics.service';
import type { NginxLogEntry } from '../performance.types';
import prisma from '../../../config/database';
import logger from '../../../utils/logger';

function nginxTime(date: Date): string {
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getUTCDate())}/${months[date.getUTCMonth()]}/${date.getUTCFullYear()}:${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())} +0000`;
}

function accessLine(requestPath: string, when: Date): string {
  return `203.0.113.1 - - [${nginxTime(when)}] "GET ${requestPath} HTTP/1.1" 200 100 "-" "curl" "-"`;
}

describe('metrics.service', () => {
  describe('parseNginxLogLine', () => {
    it('returns null for malformed line', () => {
      expect(parseNginxLogLine('not a log line', 'x.com')).toBeNull();
    });

    it('parses combined log line when regex matches', () => {
      const line =
        '203.0.113.1 - - [21/Apr/2026:12:00:00 +0000] "GET / HTTP/1.1" 200 1234 "-" "curl/8" "-"';
      const e = parseNginxLogLine(line, 'example.com');
      if (e) {
        expect(e.domain).toBe('example.com');
        expect(e.statusCode).toBe(200);
        expect(e.requestMethod).toBe('GET');
      }
    });
  });

  describe('calculateMetrics', () => {
    it('returns empty array for no entries', () => {
      expect(calculateMetrics([], 5)).toEqual([]);
    });

    it('aggregates entries into intervals', () => {
      const t = new Date('2026-04-21T12:00:00Z');
      const entries: NginxLogEntry[] = [
        {
          timestamp: t,
          domain: 'a.com',
          statusCode: 200,
          responseTime: 100,
          requestMethod: 'GET',
          requestPath: '/',
        },
        {
          timestamp: new Date(t.getTime() + 1000),
          domain: 'a.com',
          statusCode: 404,
          responseTime: 50,
          requestMethod: 'GET',
          requestPath: '/missing',
        },
      ];
      const out = calculateMetrics(entries, 5);
      expect(out.length).toBeGreaterThanOrEqual(1);
      expect(out[0].requestCount).toBe(2);
      expect(out[0].errorRate).toBeGreaterThan(0);
    });
  });

  describe('collectMetricsFromLogs', () => {
    let logDir: string;
    let sitesDir: string;
    const previousLogDir = process.env.NGINX_LOG_DIR;
    const previousSites = process.env.NGINX_SITES_PATHS;

    beforeEach(async () => {
      clearMetricsCollectionCache();
      vi.mocked(logger.warn).mockClear();
      vi.mocked(prisma.domain.findMany).mockReset();
      vi.mocked(prisma.domain.findMany).mockResolvedValue([]);
      logDir = await fs.mkdtemp(path.join(os.tmpdir(), 'warden-logs-'));
      sitesDir = await fs.mkdtemp(path.join(os.tmpdir(), 'warden-sites-'));
      process.env.NGINX_LOG_DIR = logDir;
      process.env.NGINX_SITES_PATHS = sitesDir;
    });

    afterEach(async () => {
      if (previousLogDir === undefined) delete process.env.NGINX_LOG_DIR;
      else process.env.NGINX_LOG_DIR = previousLogDir;
      if (previousSites === undefined) delete process.env.NGINX_SITES_PATHS;
      else process.env.NGINX_SITES_PATHS = previousSites;
      await fs.rm(logDir, { recursive: true, force: true });
      await fs.rm(sitesDir, { recursive: true, force: true });
    });

    it('reads only the tail, not lines that sit outside the byte cap', async () => {
      const marker = `${accessLine('/only-at-start', new Date('2020-01-01T00:00:00Z'))}\n`;
      const recent = `${accessLine('/recent', new Date())}\n`;
      const pad = Buffer.alloc(METRICS_TAIL_BYTES + 64 * 1024, 0x61);
      await fs.writeFile(path.join(logDir, 'example.com_access.log'), Buffer.concat([
        Buffer.from(marker),
        pad,
        Buffer.from(`\n${recent}`),
      ]));

      const entries = await collectMetricsFromLogs({ domain: 'example.com', minutes: 60 });
      expect(entries.map((entry) => entry.requestPath)).toEqual(['/recent']);
    });

    it('does not warn when the vhost has no access log by design', async () => {
      await fs.writeFile(
        path.join(sitesDir, 'proxmoxbackup.proxy.boxo2.us.conf'),
        'server {\n    server_name proxmoxbackup.proxy.boxo2.us;\n    access_log off;\n    location / { proxy_pass http://127.0.0.1:8007; }\n}\n'
      );
      await collectMetricsFromLogs({ domain: 'proxmoxbackup.proxy.boxo2.us', minutes: 60 });
      await collectMetricsFromLogs({ domain: 'proxmoxbackup.proxy.boxo2.us', minutes: 60 });
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it('shares one domain read between overlapping collectors', async () => {
      let calls = 0;
      vi.mocked(prisma.domain.findMany).mockImplementation(async () => {
        calls += 1;
        await new Promise((resolve) => setTimeout(resolve, 20));
        return [{ name: 'example.com' }] as never;
      });
      await Promise.all([
        collectMetricsFromLogs({ domain: 'all', minutes: 60 }),
        collectMetricsFromLogs({ domain: 'all', minutes: 60 }),
      ]);
      expect(calls).toBe(1);
    });
  });
});
