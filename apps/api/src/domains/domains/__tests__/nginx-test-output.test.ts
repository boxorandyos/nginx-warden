import { describe, expect, it } from 'vitest';
import { nginxTestFailureText, preferNginxProblemText } from '../services/nginx-test-output';

describe('nginx-test-output', () => {
  it('prefers emerg over warn lines', () => {
    const text = preferNginxProblemText(
      [
        'nginx: [warn] "ssl_stapling" ignored, no OCSP responder URL in the certificate',
        'nginx: [emerg] cannot load certificate "/etc/nginx/ssl/missing.crt": BIO_new_file() failed',
        'nginx: configuration file /etc/nginx/nginx.conf test failed',
      ].join('\n')
    );
    expect(text).toContain('[emerg]');
    expect(text).not.toContain('[warn]');
  });

  it('reads nginx text from stdout when stderr was redirected', () => {
    const text = nginxTestFailureText({
      message: 'Command failed: nginx -t 2>&1\n',
      stdout:
        'nginx: [emerg] unexpected "}" in /etc/nginx/sites-enabled/a.conf:12\nnginx: configuration file /etc/nginx/nginx.conf test failed\n',
      stderr: '',
    });
    expect(text).toContain('unexpected');
    expect(text).not.toMatch(/^Command failed/);
  });

  it('does not return only the generic command-failed line', () => {
    const text = nginxTestFailureText({
      message: 'Command failed: nginx -t 2>&1',
      stdout: '',
      stderr:
        'nginx: [warn] protocol options redefined\nnginx: [emerg] invalid parameter "http2"\n',
    });
    expect(text).toContain('invalid parameter');
    expect(text).not.toContain('[warn]');
  });
});
