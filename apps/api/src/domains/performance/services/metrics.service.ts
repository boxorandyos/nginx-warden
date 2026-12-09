/**
 * Metrics Service
 *
 * Handles log parsing, metrics collection, and calculation logic
 * for performance monitoring.
 */

import * as fs from 'fs';
import * as path from 'path';
import logger from '../../../utils/logger';
import prisma from '../../../config/database';
import { NginxLogEntry, PerformanceMetrics, MetricsCollectionOptions } from '../performance.types';

/** Read at most this many bytes from the end of each access log. */
export const METRICS_TAIL_BYTES = 2 * 1024 * 1024;
const CACHE_TTL_MS = 15_000;

type CacheEntry = { expires: number; value: Promise<NginxLogEntry[]> };
const metricsCache = new Map<string, CacheEntry>();
const missingLogNoted = new Set<string>();

export function clearMetricsCollectionCache(): void {
  metricsCache.clear();
  missingLogNoted.clear();
}

function nginxLogDir(): string {
  return process.env.NGINX_LOG_DIR || '/var/log/nginx';
}

/**
 * True when the vhost sets a real access_log path. `access_log off` and a
 * missing vhost (location-only names) have no file by design.
 */
export function vhostDefinesAccessLog(configText: string | null): boolean {
  if (configText == null) return false;
  return configText.split('\n').some((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return false;
    return /^access_log\s+\S+/.test(trimmed) && !/^access_log\s+off\b/.test(trimmed);
  });
}

async function readVhostConfig(domainName: string): Promise<string | null> {
  const dirs = (process.env.NGINX_SITES_PATHS || '/etc/nginx/sites-enabled:/etc/nginx/sites-available')
    .split(path.delimiter)
    .filter(Boolean);
  for (const dir of dirs) {
    try {
      return await fs.promises.readFile(path.join(dir, `${domainName}.conf`), 'utf8');
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * Last `maxBytes` of a file as text. Does not read the rest of the file and
 * does not keep a string per line of the whole log.
 */
export async function readCappedTail(filePath: string, maxBytes: number): Promise<string> {
  const handle = await fs.promises.open(filePath, 'r');
  try {
    const stat = await handle.stat();
    const length = Math.min(stat.size, maxBytes);
    if (length <= 0) return '';
    const start = stat.size - length;
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, start);
    let text = buffer.toString('utf8');
    if (start > 0) {
      const newline = text.indexOf('\n');
      if (newline < 0) return '';
      text = text.slice(newline + 1);
    }
    return text;
  } finally {
    await handle.close();
  }
}

/**
 * Parse a single Nginx access log line
 *
 * Current format: $remote_addr - $remote_user [$time_local] "$request" $status $body_bytes_sent "$http_referer" "$http_user_agent" "$http_x_forwarded_for"
 * Note: Since request_time is not in current log format, we estimate based on status code
 */
export const parseNginxLogLine = (line: string, domain: string): NginxLogEntry | null => {
  try {
    // Regex for current Nginx log format (without request_time)
    const regex = /^([\d\.]+) - ([\w-]+) \[(.*?)\] "(.*?)" (\d+) (\d+) "(.*?)" "(.*?)" "(.*?)"$/;
    const match = line.match(regex);

    if (!match) return null;

    const [, , , timeLocal, request, status, bodyBytes] = match;

    // Parse request method and path
    const requestParts = request.split(' ');
    const requestMethod = requestParts[0] || 'GET';
    const requestPath = requestParts[1] || '/';

    // Parse timestamp
    const timestamp = new Date(timeLocal.replace(/(\d{2})\/(\w{3})\/(\d{4}):(\d{2}):(\d{2}):(\d{2})/, '$2 $1 $3 $4:$5:$6'));

    // Estimate response time based on status code and body size
    const statusCode = parseInt(status);
    const bytes = parseInt(bodyBytes) || 0;
    let estimatedResponseTime = 50; // Base time in ms

    // Adjust based on status code
    if (statusCode >= 500) {
      estimatedResponseTime += 200; // Server errors take longer
    } else if (statusCode >= 400) {
      estimatedResponseTime += 50; // Client errors
    } else if (statusCode === 304) {
      estimatedResponseTime = 20; // Not modified - very fast
    } else if (statusCode === 200) {
      // Estimate based on response size (rough approximation)
      estimatedResponseTime += Math.min(bytes / 10000, 500); // Max 500ms for large responses
    }

    return {
      timestamp,
      domain,
      statusCode,
      responseTime: estimatedResponseTime,
      requestMethod,
      requestPath
    };
  } catch (error) {
    logger.error(`Failed to parse log line: ${line}`, error);
    return null;
  }
};

async function collectMetricsUncached(options: MetricsCollectionOptions): Promise<NginxLogEntry[]> {
  const { domain, minutes } = options;

  try {
    const logDir = nginxLogDir();
    logger.debug(`[Metrics Service] Collecting metrics from log directory: ${logDir}`);
    const entries: NginxLogEntry[] = [];
    const cutoffTime = new Date(Date.now() - minutes * 60 * 1000);

    let domains: string[] = [];
    if (domain && domain !== 'all') {
      domains = [domain];
    } else {
      const dbDomains = await prisma.domain.findMany({ select: { name: true } });
      domains = dbDomains.map((d) => d.name);
    }

    for (const domainName of domains) {
      const sslLogFile = path.join(logDir, `${domainName}_ssl_access.log`);
      const httpLogFile = path.join(logDir, `${domainName}_access.log`);

      let logFile: string | null = null;
      if (fs.existsSync(sslLogFile)) {
        logFile = sslLogFile;
      } else if (fs.existsSync(httpLogFile)) {
        logFile = httpLogFile;
      }

      if (!logFile) {
        const expectsFile = vhostDefinesAccessLog(await readVhostConfig(domainName));
        if (!expectsFile) {
          // Location-only names and `access_log off` never create this file.
          continue;
        }
        if (!missingLogNoted.has(domainName)) {
          missingLogNoted.add(domainName);
          logger.debug(`[Metrics Service] Access log not created yet for ${domainName}`);
        }
        continue;
      }

      try {
        const tail = await readCappedTail(logFile, METRICS_TAIL_BYTES);
        let rest = tail;
        while (rest.length > 0) {
          const newline = rest.indexOf('\n');
          const line = newline === -1 ? rest : rest.slice(0, newline);
          rest = newline === -1 ? '' : rest.slice(newline + 1);
          if (!line.trim()) continue;
          const entry = parseNginxLogLine(line, domainName);
          if (entry && entry.timestamp >= cutoffTime) {
            entries.push(entry);
          }
        }
      } catch (error) {
        logger.error(`Failed to read log file ${logFile}:`, error);
      }
    }

    return entries;
  } catch (error) {
    logger.error('Failed to collect metrics from logs:', error);
    return [];
  }
}

/**
 * Collect metrics from the tail of Nginx access logs.
 * getMetrics and getStats share one in-flight read per domain/window.
 */
export const collectMetricsFromLogs = async (options: MetricsCollectionOptions): Promise<NginxLogEntry[]> => {
  const key = `${options.domain || 'all'}:${options.minutes}`;
  const now = Date.now();
  const hit = metricsCache.get(key);
  if (hit && hit.expires > now) {
    return hit.value;
  }

  const value = collectMetricsUncached(options);
  metricsCache.set(key, { expires: now + CACHE_TTL_MS, value });
  return value;
};

/**
 * Calculate aggregated metrics from log entries
 */
export const calculateMetrics = (entries: NginxLogEntry[], intervalMinutes: number = 5): PerformanceMetrics[] => {
  if (entries.length === 0) return [];

  // Group entries by domain and time interval
  const metricsMap = new Map<string, any>();

  entries.forEach(entry => {
    // Round timestamp to interval
    const intervalMs = intervalMinutes * 60 * 1000;
    const roundedTime = new Date(Math.floor(entry.timestamp.getTime() / intervalMs) * intervalMs);
    const key = `${entry.domain}-${roundedTime.toISOString()}`;

    if (!metricsMap.has(key)) {
      metricsMap.set(key, {
        domain: entry.domain,
        timestamp: roundedTime,
        responseTimes: [],
        totalRequests: 0,
        errorCount: 0
      });
    }

    const metric = metricsMap.get(key);
    metric.responseTimes.push(entry.responseTime);
    metric.totalRequests += 1;
    if (entry.statusCode >= 400) {
      metric.errorCount += 1;
    }
  });

  // Calculate final metrics
  const results = Array.from(metricsMap.values()).map(metric => {
    const avgResponseTime = metric.responseTimes.reduce((sum: number, t: number) => sum + t, 0) / metric.responseTimes.length;
    const errorRate = (metric.errorCount / metric.totalRequests) * 100;
    const throughput = metric.totalRequests / intervalMinutes / 60; // requests per second

    return {
      domain: metric.domain,
      timestamp: metric.timestamp,
      responseTime: avgResponseTime,
      throughput: throughput,
      errorRate: errorRate,
      requestCount: metric.totalRequests
    };
  });

  return results.sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime());
};
