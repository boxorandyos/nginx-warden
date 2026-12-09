/**
 * Reject custom ModSecurity bodies before they are written into
 * /etc/nginx/modsec/custom_rules/*.conf, which main.conf includes globally.
 * A bad file makes `nginx -t` fail for every site.
 */

const DIRECTIVE =
  /^(SecRule|SecAction|SecMarker|SecRuleRemoveById|SecRuleRemoveByTag|SecRuleRemoveByMsg|SecRuleUpdateTargetById|SecRuleUpdateTargetByTag|SecRuleUpdateActionById|SecDefaultAction|SecComponentSignature|SecArgumentsLimit|SecRequestBodyAccess|SecRequestBodyLimit|SecRequestBodyNoFilesLimit|SecResponseBodyAccess|SecResponseBodyLimit|SecAuditEngine|SecAuditLogRelevantStatus|SecAuditLogParts|SecDebugLogLevel|SecTmpDir|SecDataDir|SecCollectionTimeout)\b/;

export interface RuleSyntaxResult {
  valid: boolean;
  error?: string;
}

/** True when this SecRule's action list ends the rule with `chain`. */
function ruleActionsContinueChain(line: string): boolean {
  const quoted = line.match(/"([^"]*)"\s*$/);
  const actions = quoted ? quoted[1] : line;
  return /(?:^|,)\s*chain\s*(?:,|$)/.test(actions);
}

function countUnescapedQuotes(line: string): number {
  let count = 0;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '\\') {
      i += 1;
      continue;
    }
    if (line[i] === '"') count += 1;
  }
  return count;
}

/** Join ModSecurity backslash continuations into logical directives. */
export function joinRuleLines(content: string): string[] {
  const logical: string[] = [];
  let buffer = '';

  for (const raw of content.split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (!buffer && (!trimmed || trimmed.startsWith('#'))) continue;
    if (trimmed.startsWith('#')) continue;

    if (trimmed.endsWith('\\')) {
      buffer += `${trimmed.slice(0, -1).trimEnd()} `;
      continue;
    }

    buffer += trimmed;
    const joined = buffer.trim();
    buffer = '';
    if (joined) logical.push(joined);
  }

  if (buffer.trim()) logical.push(buffer.trim());
  return logical;
}

export function validateCustomRuleSyntax(content: string | null | undefined): RuleSyntaxResult {
  if (content == null || !String(content).trim()) {
    return { valid: false, error: 'Rule content is empty' };
  }
  if (content.includes('\0')) {
    return { valid: false, error: 'Rule content contains a null byte' };
  }

  const lines = joinRuleLines(content);
  if (lines.length === 0) {
    return { valid: false, error: 'Rule content has no directives' };
  }

  let chained = false;
  for (const line of lines) {
    if (/^(Include|include)\b/.test(line)) {
      return {
        valid: false,
        error: 'Include is not allowed in a custom rule',
      };
    }
    if (!DIRECTIVE.test(line)) {
      return {
        valid: false,
        error: `Unrecognized directive: ${line.slice(0, 80)}`,
      };
    }
    const name = line.split(/\s/, 1)[0];
    // Only SecRule and SecAction carry an id. SecRuleRemoveById and the other
    // SecRule* directives do not. A later SecRule in a chain omits id.
    if (
      (name === 'SecRule' || name === 'SecAction') &&
      !chained &&
      !/\bid\s*:\s*\d+/.test(line)
    ) {
      return { valid: false, error: 'SecRule and SecAction must include a numeric id:' };
    }
    if (countUnescapedQuotes(line) % 2 !== 0) {
      return { valid: false, error: 'Unbalanced double quotes' };
    }
    chained = name === 'SecRule' && ruleActionsContinueChain(line);
  }

  return { valid: true };
}
