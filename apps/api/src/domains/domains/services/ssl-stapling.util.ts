import { X509Certificate } from 'crypto';

/**
 * Node's X509Certificate.infoAccess looks like:
 *   OCSP - URI:http://ocsp.example.com
 *   CA Issuers - URI:http://certs.example.com/ca.crt
 * ZeroSSL certificates often omit the OCSP URI. nginx then warns on every
 * `nginx -t` when ssl_stapling is turned on unconditionally.
 */
export function infoAccessHasOcspResponder(infoAccess: string | undefined | null): boolean {
  if (!infoAccess) return false;
  return /OCSP\s*-\s*URI:\s*https?:\/\/\S+/i.test(infoAccess);
}

export function certificateHasOcspResponder(pem: string | null | undefined): boolean {
  if (!pem || !pem.includes('BEGIN CERTIFICATE')) return false;
  try {
    const cert = new X509Certificate(pem);
    return infoAccessHasOcspResponder(cert.infoAccess);
  } catch {
    return false;
  }
}

/** Indented nginx directives, or empty when the certificate has no OCSP URL. */
export function sslStaplingDirectives(pem: string | null | undefined): string {
  if (!certificateHasOcspResponder(pem)) return '';
  return '    ssl_stapling on;\n    ssl_stapling_verify on;\n';
}
