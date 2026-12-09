/**
 * nginx -t writes warnings and errors to stderr. `nginx -t 2>&1` moves that
 * text onto stdout, so Node's exec error.message is only "Command failed: ..."
 * and error.stderr is empty. Prefer [emerg]/[error] lines over [warn] noise.
 */

function asText(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  return String(value);
}

export function preferNginxProblemText(output: string): string {
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^Command failed:/i.test(line));

  const severe = lines.filter((line) => /\[(emerg|error|crit|alert)\]/i.test(line));
  if (severe.length > 0) return severe.join('\n');

  const nonWarn = lines.filter((line) => !/\[warn\]/i.test(line));
  if (nonWarn.length > 0) return nonWarn.join('\n');

  return lines.join('\n');
}

export function nginxTestFailureText(error: {
  message?: string;
  stdout?: unknown;
  stderr?: unknown;
}): string {
  const combined = [asText(error.stderr), asText(error.stdout)].filter(Boolean).join('\n');
  const fromStreams = preferNginxProblemText(combined);
  if (fromStreams) return fromStreams;

  const fromMessage = preferNginxProblemText(asText(error.message));
  if (fromMessage) return fromMessage;

  return asText(error.message).trim() || 'nginx -t failed';
}
