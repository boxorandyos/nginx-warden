import { describe, expect, it } from 'vitest';
import { permanentAcmeBackoffMs, planAcmeRenewal } from '../acme-renew-plan';

describe('acme-renew-plan', () => {
  it('falls back to Let\'s Encrypt when ZeroSSL EAB is missing', () => {
    expect(
      planAcmeRenewal({
        storedProvider: 'zerossl',
        issuer: 'ZeroSSL',
        defaultProvider: 'letsencrypt',
        eabKid: '',
        eabHmacKey: null,
      })
    ).toEqual({ provider: 'letsencrypt', fellBackFromZeroSsl: true });
  });

  it('keeps ZeroSSL when both EAB values are set', () => {
    expect(
      planAcmeRenewal({
        storedProvider: 'zerossl',
        issuer: 'ZeroSSL',
        defaultProvider: 'letsencrypt',
        eabKid: 'kid',
        eabHmacKey: 'hmac',
      })
    ).toEqual({ provider: 'zerossl', fellBackFromZeroSsl: false });
  });

  it('backs off permanent EAB errors for a day', () => {
    expect(
      permanentAcmeBackoffMs(
        'ZeroSSL requires External Account Binding (EAB) credentials.'
      )
    ).toBe(24 * 60 * 60 * 1000);
    expect(permanentAcmeBackoffMs('Rate limited by CA')).toBeNull();
  });
});
