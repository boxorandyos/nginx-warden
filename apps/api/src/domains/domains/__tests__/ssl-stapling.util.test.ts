import { execFileSync } from 'child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import {
  certificateHasOcspResponder,
  infoAccessHasOcspResponder,
  sslStaplingDirectives,
} from '../services/ssl-stapling.util';

function pemWith(extfile: string | null): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'ocsp-'));
  const key = path.join(dir, 'key.pem');
  const csr = path.join(dir, 'req.csr');
  const crt = path.join(dir, 'cert.pem');
  execFileSync('openssl', [
    'req',
    '-newkey',
    'rsa:2048',
    '-keyout',
    key,
    '-out',
    csr,
    '-nodes',
    '-subj',
    '/CN=stapling.example',
  ]);
  const args = ['x509', '-req', '-in', csr, '-signkey', key, '-days', '1', '-out', crt];
  if (extfile) args.push('-extfile', extfile);
  execFileSync('openssl', args);
  return readFileSync(crt, 'utf8');
}

describe('ssl-stapling.util', () => {
  it('detects an OCSP URI in infoAccess text', () => {
    expect(infoAccessHasOcspResponder('OCSP - URI:http://ocsp.example.com')).toBe(true);
    expect(infoAccessHasOcspResponder('CA Issuers - URI:http://certs.example.com/ca.crt')).toBe(
      false
    );
    expect(infoAccessHasOcspResponder(undefined)).toBe(false);
  });

  it('omits stapling directives when the certificate has no OCSP URL', () => {
    const pem = pemWith(null);
    expect(certificateHasOcspResponder(pem)).toBe(false);
    expect(sslStaplingDirectives(pem)).toBe('');
    expect(sslStaplingDirectives('not a cert')).toBe('');
  });

  it('emits stapling only when an OCSP responder URL is present', () => {
    const ext = path.join(mkdtempSync(path.join(tmpdir(), 'ocsp-ext-')), 'ext.cnf');
    writeFileSync(ext, 'authorityInfoAccess=OCSP;URI:http://ocsp.example.com\n');
    const pem = pemWith(ext);
    expect(certificateHasOcspResponder(pem)).toBe(true);
    expect(sslStaplingDirectives(pem)).toContain('ssl_stapling on;');
    expect(sslStaplingDirectives(pem)).toContain('ssl_stapling_verify on;');
  });
});
