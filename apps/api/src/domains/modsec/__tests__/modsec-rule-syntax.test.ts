import { describe, expect, it } from 'vitest';
import { validateCustomRuleSyntax } from '../modsec-rule-syntax';

const VALID = `SecRule REQUEST_URI "@rx \\\\.env" \\
    "id:100001,\\
    phase:1,\\
    deny,\\
    status:403,\\
    msg:'blocked'"`;

describe('modsec-rule-syntax', () => {
  it('accepts a continued SecRule with an id', () => {
    expect(validateCustomRuleSyntax(VALID)).toEqual({ valid: true });
  });

  it('rejects text that is not a ModSecurity directive', () => {
    const result = validateCustomRuleSyntax('this is not a rule\n');
    expect(result.valid).toBe(false);
    expect(result.error).toMatch(/Unrecognized directive/);
  });

  it('rejects SecRule without an id before it can be included', () => {
    const result = validateCustomRuleSyntax('SecRule ARGS "@rx admin" "phase:1,deny"');
    expect(result.valid).toBe(false);
    expect(result.error).toMatch(/id:/);
  });

  it('rejects Include and unbalanced quotes', () => {
    expect(validateCustomRuleSyntax('Include /tmp/evil.conf').valid).toBe(false);
    expect(
      validateCustomRuleSyntax('SecRule ARGS "@rx admin" "id:9,phase:1,deny')
    ).toEqual({ valid: false, error: 'Unbalanced double quotes' });
  });

  it('rejects empty bodies', () => {
    expect(validateCustomRuleSyntax('   \n# only a comment\n').valid).toBe(false);
  });
});
