import { describe, expect, it, vi } from 'vitest';
import type { DomainWithRelations } from '../domains.types';
import { PATHS } from '../../../shared/constants/paths.constants';

vi.mock('../../../utils/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../../../config/database', () => ({
  default: {
    authPolicy: {
      findFirst: vi.fn().mockResolvedValue(null),
    },
  },
}));

import { NginxConfigService } from '../services/nginx-config.service';
import {
  acmeChallengeLocationBlock,
  acmeChallengeSnippet,
  isAcmeHttp01Location,
} from '../services/acme-challenge.nginx';
import { getDefaultNginxTemplate } from '../../system/default-server.service';

function domain(overrides: Record<string, unknown> = {}): DomainWithRelations {
  return {
    id: 'dom-1',
    name: 'boxorandyos.com',
    status: 'active',
    sslEnabled: true,
    sslCertificate: {
      id: 'cert-1',
      certificate: 'not-a-cert',
      chain: null,
    },
    upstreams: [{ protocol: 'http', host: '10.0.0.5', port: 8080 }],
    loadBalancer: null,
    realIpEnabled: false,
    hstsEnabled: false,
    http2Enabled: false,
    grpcEnabled: false,
    clientMaxBodySize: 1,
    customLocations: [],
    accessLists: [],
    modsecEnabled: false,
    limitReqPerMinute: 0,
    limitConnPerAddr: 0,
    ...overrides,
  } as DomainWithRelations;
}

interface LocationBlock {
  header: string;
  body: string;
}

function withoutHashComments(config: string): string {
  return config.replace(/#[^\n]*/g, '');
}

function locationBlocks(config: string): LocationBlock[] {
  const source = withoutHashComments(config);
  const blocks: LocationBlock[] = [];
  const re = /location\s+([^{]+)\{/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(source))) {
    const header = match[1].trim();
    let depth = 1;
    let i = re.lastIndex;
    const bodyStart = i;
    while (i < source.length && depth > 0) {
      if (source[i] === '{') depth++;
      else if (source[i] === '}') depth--;
      i++;
    }
    blocks.push({ header, body: source.slice(bodyStart, i - 1) });
    re.lastIndex = i;
  }
  return blocks;
}

function challengeLocation(config: string): LocationBlock {
  const block = locationBlocks(config).find((b) => b.header === '^~ /.well-known/acme-challenge/');
  expect(block, config).toBeDefined();
  return block as LocationBlock;
}

function expectStaticChallenge(config: string) {
  const block = challengeLocation(config);
  expect(block.body).toContain('default_type "text/plain"');
  expect(block.body).toContain(`root ${PATHS.WEBROOT}`);
  expect(block.body).toContain('try_files $uri =404');
  expect(block.body).not.toMatch(/proxy_pass|grpc_pass|return\s+301/);
}

describe('acmeChallengeLocationBlock', () => {
  it('serves the token as a small text file from the webroot', () => {
    const block = acmeChallengeLocationBlock();
    expectStaticChallenge(block);
    expect(block).not.toMatch(/proxy_pass|grpc_pass/);
    expect(acmeChallengeSnippet()).toContain(block.trim());
    expect(isAcmeHttp01Location('/.well-known/acme-challenge')).toBe(true);
    expect(isAcmeHttp01Location('/.well-known/acme-challenge/extra')).toBe(true);
    expect(isAcmeHttp01Location('/api')).toBe(false);
    expect(isAcmeHttp01Location('~ ^/.well-known/acme-challenge/')).toBe(false);
    expect(isAcmeHttp01Location('=/.well-known/acme-challenge/')).toBe(true);
    expect(isAcmeHttp01Location('= /.well-known/acme-challenge/')).toBe(true);
    expect(isAcmeHttp01Location('="/.well-known/acme-challenge/token"')).toBe(true);
    expect(isAcmeHttp01Location('=/other')).toBe(false);
  });
});

describe('vhost ACME HTTP-01', () => {
  const service = new NginxConfigService();

  async function httpBlock(value: DomainWithRelations): Promise<string> {
    return (service as unknown as {
      generateHttpServerBlock: (d: DomainWithRelations) => Promise<string>;
    }).generateHttpServerBlock(value);
  }

  async function httpsBlock(value: DomainWithRelations): Promise<string> {
    return (service as unknown as {
      generateHttpsServerBlock: (d: DomainWithRelations) => Promise<string>;
    }).generateHttpsServerBlock(value);
  }

  it('answers HTTP-01 on port 80 instead of redirecting it to the HTTPS proxy', async () => {
    const config = await httpBlock(domain());

    const source = withoutHashComments(config);
    const beforeLocations = source.slice(0, source.search(/\blocation\b/));
    expect(beforeLocations).not.toMatch(/\breturn\b/);
    expect(config).not.toContain('include /etc/nginx/snippets/acme-challenge.conf');
    // URL ACL locations are exact or regex and would handle the request
    // instead of redirecting it to HTTPS.
    expect(config).not.toContain('include /etc/nginx/conf.d/acl-rules.conf');

    expectStaticChallenge(config);

    const redirect = locationBlocks(config).find((b) => b.header === '^~ /');
    expect(redirect?.body).toContain('return 301 https://$server_name$request_uri');
    expect(redirect?.body).not.toMatch(/proxy_pass/);
  });

  it('still applies ACL rules on the HTTPS server', async () => {
    const config = await httpsBlock(domain());
    expect(config).toContain('include /etc/nginx/conf.d/acl-rules.conf');
    expectStaticChallenge(config);
  });

  it('serves the same file on HTTPS instead of proxying the challenge', async () => {
    const config = await httpsBlock(domain());
    expectStaticChallenge(config);

    const proxy = locationBlocks(config).find((b) => b.header === '/');
    expect(proxy?.body).toContain('proxy_pass http://boxorandyos_com_backend');
    expect(challengeLocation(config).body).not.toContain('proxy_pass');
  });

  it('keeps an HTTP-only vhost challenge off the upstream', async () => {
    const config = await httpBlock(
      domain({
        sslEnabled: false,
        sslCertificate: null,
        customLocations: [
          {
            path: '/.well-known/acme-challenge',
            useUpstream: true,
            upstreamType: 'proxy_pass',
            upstreams: [{ host: '10.0.0.9', port: 80 }],
          },
          {
            path: '/app',
            useUpstream: true,
            upstreamType: 'proxy_pass',
            upstreams: [{ host: '10.0.0.8', port: 8080 }],
          },
        ],
      })
    );

    expectStaticChallenge(config);
    const blocks = locationBlocks(config);
    expect(blocks.filter((b) => b.header.includes('acme-challenge'))).toHaveLength(2);
    expect(blocks.find((b) => b.header === '^~ /app')?.body).toContain('proxy_pass');
    expect(blocks.find((b) => b.header === '/')?.body).toContain(
      'proxy_pass http://boxorandyos_com_backend'
    );
    expect(config).toContain('include /etc/nginx/conf.d/acl-rules.conf');
  });

  it('drops exact ACME locations that would outrank the webroot block', async () => {
    const config = await httpBlock(
      domain({
        sslEnabled: false,
        sslCertificate: null,
        customLocations: [
          {
            path: '=/.well-known/acme-challenge/',
            useUpstream: false,
            config: 'proxy_pass http://10.0.0.9;',
          },
          {
            path: '=/.well-known/acme-challenge/token',
            useUpstream: true,
            upstreamType: 'proxy_pass',
            upstreams: [{ host: '10.0.0.9', port: 80 }],
          },
        ],
      })
    );

    expectStaticChallenge(config);
    const blocks = locationBlocks(config);
    const acme = blocks.filter((b) => b.header.includes('acme-challenge'));
    expect(acme).toHaveLength(2);
    expect(acme.every((b) => !/proxy_pass/.test(b.body))).toBe(true);
    expect(config).not.toContain('10.0.0.9');
  });

  it('serves the challenge from the default site webroot', () => {
    const config = getDefaultNginxTemplate();
    const block = challengeLocation(config);
    expect(block.body).toContain('default_type "text/plain"');
    expect(block.body).not.toMatch(/proxy_pass/);
    expect(config).toContain('root /var/www/html');
  });
});
