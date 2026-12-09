import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const script = path.resolve(__dirname, '../../../../../../scripts/apply-update-from-remote.sh');

function namesAccepted(remote: string, branch: string): boolean {
  try {
    execFileSync('bash', [script, '--validate-git-names', remote, branch], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

describe('apply-update git names', () => {
  it('accepts main and a branch that contains a slash', () => {
    expect(namesAccepted('origin', 'main')).toBe(true);
    expect(namesAccepted('origin', 'feature/foo')).toBe(true);
  });

  it('rejects dot-dot segments and remote URLs', () => {
    expect(namesAccepted('origin', '..')).toBe(false);
    expect(namesAccepted('origin', '../etc')).toBe(false);
    expect(namesAccepted('origin', 'feature/../x')).toBe(false);
    expect(namesAccepted('https://user:pass@github.com/a/b', 'main')).toBe(false);
  });
});
