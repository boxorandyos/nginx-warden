import {
  AcmeProviderId,
  inferProviderFromIssuer,
  normalizeAcmeProvider,
} from './ssl-issuer.util';

export interface AcmeRenewPlan {
  provider: AcmeProviderId;
  /** True when ZeroSSL was requested but EAB credentials are missing. */
  fellBackFromZeroSsl: boolean;
}

/**
 * Same provider choice as a manual renew: ZeroSSL without EAB uses Let's Encrypt.
 */
export function planAcmeRenewal(input: {
  storedProvider?: string | null;
  issuer?: string | null;
  defaultProvider: AcmeProviderId;
  eabKid?: string | null;
  eabHmacKey?: string | null;
}): AcmeRenewPlan {
  const provider =
    normalizeAcmeProvider(input.storedProvider) ||
    inferProviderFromIssuer(input.issuer) ||
    input.defaultProvider;
  const hasEab = Boolean(input.eabKid && input.eabHmacKey);
  if (provider === 'zerossl' && !hasEab) {
    return { provider: 'letsencrypt', fellBackFromZeroSsl: true };
  }
  return { provider, fellBackFromZeroSsl: false };
}

/** Config errors that will fail the same way on every hourly tick. */
export function permanentAcmeBackoffMs(message: string | undefined | null): number | null {
  const text = (message || '').toLowerCase();
  if (
    text.includes('external account binding') ||
    text.includes('eab credential') ||
    text.includes('eab key') ||
    /\beab\b/.test(text)
  ) {
    return 24 * 60 * 60 * 1000;
  }
  return null;
}
