import { describe, expect, it } from 'vitest';
import { classifyHttpStatus, mapPool, upstreamProbeTarget } from '../upstream-probe';

describe('upstream-probe', () => {
  it('uses the upstream protocol for http and https', () => {
    expect(upstreamProbeTarget({ host: '10.0.0.5', port: 443, protocol: 'https' })).toEqual({
      protocol: 'https',
      url: 'https://10.0.0.5:443/',
    });
    expect(upstreamProbeTarget({ host: 'app.internal', port: 8080, protocol: 'http' })?.url).toBe(
      'http://app.internal:8080/'
    );
  });

  it('does not build an http probe for non-HTTP upstreams', () => {
    expect(upstreamProbeTarget({ host: '10.0.0.8', port: 5432, protocol: 'tcp' })).toBeNull();
    expect(upstreamProbeTarget({ host: 'grpc.internal', port: 50051, protocol: 'grpc' })).toBeNull();
  });

  it('rejects hosts that are not safe to pass to curl', () => {
    expect(upstreamProbeTarget({ host: '10.0.0.1;rm', port: 80, protocol: 'http' })).toBeNull();
    expect(upstreamProbeTarget({ host: 'ok.example', port: 0, protocol: 'http' })).toBeNull();
  });

  it('does not treat non-numeric curl output as down', () => {
    expect(classifyHttpStatus('')).toBe('unknown');
    expect(classifyHttpStatus('curl: (7) Failed to connect')).toBe('unknown');
    expect(classifyHttpStatus('200')).toBe('up');
    expect(classifyHttpStatus('404')).toBe('up');
    expect(classifyHttpStatus('503')).toBe('down');
    expect(classifyHttpStatus('000')).toBe('down');
  });

  it('runs probes with a concurrency cap', async () => {
    let active = 0;
    let maxActive = 0;
    const results = await mapPool([1, 2, 3, 4], 2, async (n) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return n * 2;
    });
    expect(results).toEqual([2, 4, 6, 8]);
    expect(maxActive).toBeLessThanOrEqual(2);
  });
});
