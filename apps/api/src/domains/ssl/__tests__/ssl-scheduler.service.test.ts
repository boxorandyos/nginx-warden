import { describe, expect, it, vi, beforeEach } from 'vitest';

vi.mock('../../../utils/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../ssl.repository', () => ({
  sslRepository: {
    findAll: vi.fn(),
    update: vi.fn(),
    findById: vi.fn(),
    updateDomainSSLExpiry: vi.fn(),
  },
}));

vi.mock('../services/acme.service', () => ({
  acmeService: {
    getDefaultCA: () => 'letsencrypt',
    issueCertificate: vi.fn(),
    renewCertificate: vi.fn(),
    parseCertificate: vi.fn(),
  },
}));

vi.mock('../../../config/database', () => ({
  default: {
    systemConfig: {
      findFirst: vi.fn().mockResolvedValue(null),
    },
  },
}));

vi.mock('../../domains/services/nginx-reload.service', () => ({
  nginxReloadService: { autoReload: vi.fn().mockResolvedValue(true) },
}));

import { SSLSchedulerService } from '../services/ssl-scheduler.service';
import { sslRepository } from '../ssl.repository';
import { acmeService } from '../services/acme.service';

const expiringZeroSsl = {
  id: 'cert-1',
  autoRenew: true,
  issuer: 'ZeroSSL',
  acmeProvider: 'zerossl',
  validTo: new Date(Date.now() - 24 * 60 * 60 * 1000),
  domainId: 'dom-1',
  domain: { name: 'example.com' },
};

describe('SSLSchedulerService auto-renew', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('re-issues with Let\'s Encrypt when ZeroSSL EAB is missing', async () => {
    vi.mocked(sslRepository.findAll).mockResolvedValue([expiringZeroSsl] as never);
    vi.mocked(acmeService.issueCertificate).mockResolvedValue({
      certificate: 'cert',
      privateKey: 'key',
      chain: 'chain',
      fullchain: 'full',
    });
    vi.mocked(acmeService.parseCertificate).mockResolvedValue({
      commonName: 'example.com',
      sans: ['example.com'],
      issuer: "Let's Encrypt",
      validFrom: new Date(),
      validTo: new Date(Date.now() + 90 * 24 * 60 * 60 * 1000),
      serialNumber: '1',
    } as never);
    vi.mocked(sslRepository.update).mockResolvedValue({} as never);
    vi.mocked(sslRepository.findById).mockResolvedValue({ domainId: 'dom-1' } as never);

    const scheduler = new SSLSchedulerService();
    await scheduler.checkAndRenewExpiringCertificates();

    expect(acmeService.renewCertificate).not.toHaveBeenCalled();
    expect(acmeService.issueCertificate).toHaveBeenCalledWith(
      expect.objectContaining({ domain: 'example.com', provider: 'letsencrypt', force: true })
    );
  });

  it('does not retry a permanent EAB error on the next hourly check', async () => {
    vi.mocked(sslRepository.findAll).mockResolvedValue([expiringZeroSsl] as never);
    vi.mocked(acmeService.issueCertificate).mockRejectedValue(
      new Error('ZeroSSL requires External Account Binding (EAB) credentials.')
    );

    const scheduler = new SSLSchedulerService();
    await scheduler.checkAndRenewExpiringCertificates();
    await scheduler.checkAndRenewExpiringCertificates();

    expect(acmeService.issueCertificate).toHaveBeenCalledTimes(1);
  });
});
