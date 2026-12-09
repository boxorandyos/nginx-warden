import { describe, expect, it } from 'vitest';
import { retryWithBackoff } from '../retry';

describe('retryWithBackoff', () => {
  it('returns the first successful result', async () => {
    let calls = 0;
    const result = await retryWithBackoff(
      async () => {
        calls += 1;
        if (calls < 3) throw new Error('down');
        return 'ok';
      },
      { attempts: 5, initialDelayMs: 1, maxDelayMs: 2 }
    );
    expect(result).toBe('ok');
    expect(calls).toBe(3);
  });

  it('throws the last error after attempts are exhausted', async () => {
    let calls = 0;
    await expect(
      retryWithBackoff(
        async () => {
          calls += 1;
          throw new Error('nope');
        },
        { attempts: 2, initialDelayMs: 1, maxDelayMs: 1 }
      )
    ).rejects.toThrow('nope');
    expect(calls).toBe(2);
  });
});
