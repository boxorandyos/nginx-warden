import * as fs from 'fs/promises';
import * as path from 'path';
import { exec } from 'child_process';
import { promisify } from 'util';
import logger from '../../../utils/logger';
import { PATHS } from '../../../shared/constants/paths.constants';
import { DomainWithRelations } from '../domains.types';
import { cloudflareIpsService } from './cloudflare-ips.service';
import { DEFAULT_CLIENT_MAX_BODY_SIZE } from '../../../shared/constants/domain.constants';
import { ModsecEngineMode } from '@prisma/client';
import {
  nginxLocationMatch,
  sortLocationsLongestFirst,
  validateCustomLocations,
} from './custom-locations.util';
import { http2ListenModeFromNginxV, type Http2ListenMode } from './nginx-http2.util';
import { nginxTestFailureText } from './nginx-test-output';
import { sslStaplingDirectives } from './ssl-stapling.util';
import { acmeChallengeLocationBlock, isAcmeHttp01Location } from './acme-challenge.nginx';
import { getMergedCorsOrigins } from '../../system/portal-access-sync.service';
import { resolvePolicy } from '../../identity/services/policy.service';
import { AuthRequirementTarget } from '@prisma/client';

const execAsync = promisify(exec);

/**
 * Service for generating Nginx configuration files
 */
export class NginxConfigService {
  private readonly sitesAvailable = PATHS.NGINX.SITES_AVAILABLE;
  private readonly sitesEnabled = PATHS.NGINX.SITES_ENABLED;
  private http2ListenModeCache: Http2ListenMode | null = null;

  /**
   * Prefer `http2 on;` on nginx ≥1.25.1; keep legacy `listen … http2` on older builds.
   */
  private async getHttp2ListenMode(): Promise<Http2ListenMode> {
    if (this.http2ListenModeCache) {
      return this.http2ListenModeCache;
    }
    try {
      const { stdout, stderr } = await execAsync('nginx -v 2>&1', { timeout: 5000 });
      this.http2ListenModeCache = http2ListenModeFromNginxV(`${stdout}${stderr}`);
    } catch {
      // Prefer legacy listen-flag if version is unknown — works on all supported builds
      this.http2ListenModeCache = 'listen';
    }
    return this.http2ListenModeCache;
  }

  /**
   * Validate nginx configuration syntax
   * @returns {Promise<{valid: boolean, error?: string}>}
   */
  async validateNginxConfig(): Promise<{ valid: boolean; error?: string }> {
    try {
      const { stdout, stderr } = await execAsync('nginx -t 2>&1', { timeout: 15000 });
      const output = stdout + stderr;
      
      if (output.includes('syntax is ok') && output.includes('test is successful')) {
        logger.info('Nginx configuration validation passed');
        return { valid: true };
      }
      
      logger.error('Nginx configuration validation failed:', output);
      return { valid: false, error: output };
    } catch (error: any) {
      const text = nginxTestFailureText(error);
      logger.error('Nginx configuration validation error:', text);
      return { valid: false, error: text };
    }
  }

  /**
   * Generate complete Nginx configuration for a domain
   * @param options.deferValidation - When true, write the file/symlink but do not run
   *   nginx -t (and never restore a prior broken backup). Used by SSL heal batch repair.
   */
  async generateConfig(
    domain: DomainWithRelations,
    options: { deferValidation?: boolean } = {}
  ): Promise<void> {
    const configPath = path.join(this.sitesAvailable, `${domain.name}.conf`);
    const enabledPath = path.join(this.sitesEnabled, `${domain.name}.conf`);
    const backupPath = path.join(this.sitesAvailable, `${domain.name}.conf.backup`);
    const deferValidation = options.deferValidation === true;

    // Debug logging
    logger.info(`Generating nginx config for ${domain.name}:`);
    logger.info(`- SSL Enabled: ${domain.sslEnabled}`);
    logger.info(`- Has SSL Certificate: ${!!domain.sslCertificate}`);
    if (domain.sslCertificate) {
      logger.info(`- Certificate ID: ${domain.sslCertificate.id}`);
    }

    const locationCheck = validateCustomLocations(domain.customLocations as any);
    if (!locationCheck.valid) {
      throw new Error(`Invalid path-based routing: ${locationCheck.errors.join('; ')}`);
    }

    // Generate configuration blocks
    const websocketMapBlock = this.generateWebSocketMapBlock();
    const limitZonesBlock = this.generateLimitZonesBlock(domain);
    const upstreamBlock = this.generateUpstreamBlock(domain);
    const httpServerBlock = await this.generateHttpServerBlock(domain);
    const httpsServerBlock = await this.generateHttpsServerBlock(domain);

    const fullConfig = websocketMapBlock + limitZonesBlock + upstreamBlock + httpServerBlock + httpsServerBlock;

    // Write configuration file
    try {
      await fs.mkdir(this.sitesAvailable, { recursive: true });
      await fs.mkdir(this.sitesEnabled, { recursive: true });

      // Backup existing config if it exists (only used when we validate immediately)
      if (!deferValidation) {
        try {
          await fs.copyFile(configPath, backupPath);
          logger.info(`Backed up existing config to ${backupPath}`);
        } catch (e) {
          // No existing config to backup
        }
      }

      await fs.writeFile(configPath, fullConfig);

      // Always refresh the enabled symlink when the domain is active, OR when a
      // stale enabled entry still exists (e.g. SSL deleted but conf left behind).
      let enabledExists = false;
      try {
        await fs.lstat(enabledPath);
        enabledExists = true;
      } catch {
        enabledExists = false;
      }
      if (domain.status === 'active' || enabledExists) {
        try {
          await fs.unlink(enabledPath);
        } catch (e) {
          // File doesn't exist, ignore
        }
        await fs.symlink(configPath, enabledPath);
      }

      if (deferValidation) {
        logger.info(`Nginx configuration written for ${domain.name} (validation deferred)`);
        return;
      }

      // Validate nginx configuration
      const validation = await this.validateNginxConfig();
      
      if (!validation.valid) {
        // Restore backup if validation fails
        logger.error(`Nginx config validation failed for ${domain.name}, restoring backup`);
        try {
          await fs.copyFile(backupPath, configPath);
          logger.info('Backup restored successfully');
        } catch (restoreError) {
          logger.error('Failed to restore backup:', restoreError);
        }
        
        throw new Error(`Invalid nginx configuration: ${validation.error}`);
      }

      logger.info(`Nginx configuration generated and validated for ${domain.name}`);
      
      // Clean up backup after successful validation
      try {
        await fs.unlink(backupPath);
      } catch (e) {
        // Ignore cleanup errors
      }
    } catch (error) {
      logger.error(`Failed to generate nginx config for ${domain.name}:`, error);
      throw error;
    }
  }

  /**
   * Get client max body size for a domain
   * Returns the configured value or default if not set
   */
  private getClientMaxBodySize(domain: DomainWithRelations): number {
    return domain.clientMaxBodySize || DEFAULT_CLIENT_MAX_BODY_SIZE;
  }

  /**
   * Generate WebSocket map block for connection upgrade
   * This enables WebSocket support for all domains by default
   */
  private generateWebSocketMapBlock(): string {
    return `
# WebSocket support - Map for connection upgrade
map $http_upgrade $connection_upgrade {
    default upgrade;
    '' close;
}

`;
  }

  /** Safe suffix for limit_req_zone / limit_conn_zone names */
  private limitZoneSuffix(domain: DomainWithRelations): string {
    return domain.name.replace(/[^a-zA-Z0-9_]/g, '_');
  }

  /**
   * limit_* zones must live in http context (this file is included inside http {})
   */
  private generateLimitZonesBlock(domain: DomainWithRelations): string {
    const z = this.limitZoneSuffix(domain);
    const reqZone = `wr_${z}`;
    const connZone = `wc_${z}`;
    const lines: string[] = [];
    if (domain.limitReqPerMinute > 0) {
      const rate = Math.min(domain.limitReqPerMinute, 100000);
      lines.push(`limit_req_zone $binary_remote_addr zone=${reqZone}:10m rate=${rate}r/m;`);
    }
    if (domain.limitConnPerAddr > 0) {
      lines.push(`limit_conn_zone $binary_remote_addr zone=${connZone}:10m;`);
    }
    if (lines.length === 0) return '';
    return `# L7 rate limits (Nginx Warden — per domain)\n${lines.join('\n')}\n\n`;
  }

  private generateLimitLocationDirectives(domain: DomainWithRelations): string {
    const z = this.limitZoneSuffix(domain);
    const reqZone = `wr_${z}`;
    const connZone = `wc_${z}`;
    const parts: string[] = [];
    if (domain.limitReqPerMinute > 0) {
      const burst = Math.max(1, Math.min(domain.limitReqBurst || 20, 5000));
      parts.push(`limit_req zone=${reqZone} burst=${burst} nodelay;`);
    }
    if (domain.limitConnPerAddr > 0) {
      const max = Math.min(domain.limitConnPerAddr, 10000);
      parts.push(`limit_conn ${connZone} ${max};`);
    }
    if (parts.length === 0) return '';
    return `        ${parts.join('\n        ')}\n`;
  }

  private generateModsecurityCrowdsecServerBlock(domain: DomainWithRelations): string {
    const lines: string[] = [];
    lines.push(domain.modsecEnabled ? '    modsecurity on;' : '    modsecurity off;');
    if (domain.modsecEnabled && domain.modsecEngineMode === ModsecEngineMode.DetectionOnly) {
      lines.push(`    modsecurity_rules 'SecRuleEngine DetectionOnly';`);
    }
    if (domain.crowdsecAppsecEnabled) {
      const inc = process.env.CROWDSEC_APPSEC_INCLUDE?.trim();
      if (inc) {
        lines.push(`    include ${inc};`);
      } else {
        lines.push(
          '    # CrowdSec AppSec: set CROWDSEC_APPSEC_INCLUDE in API env to an nginx include with connector rules'
        );
      }
    }
    if (domain.crowdsecNginxEnabled) {
      if (process.env.ENABLE_CROWDSEC_NGINX_LUA === 'true') {
        lines.push(`    access_by_lua_block {`);
        lines.push(`      local cs = require "crowdsec"`);
        lines.push(`      cs.run()`);
        lines.push(`    }`);
      } else {
        lines.push(
          '    # CrowdSec L7: set ENABLE_CROWDSEC_NGINX_LUA=true on API after installing crowdsec-nginx-bouncer (Lua)'
        );
      }
    }
    return lines.join('\n') + '\n';
  }

  /**
   * Generate upstream block for load balancing
   */
  private generateUpstreamBlock(domain: DomainWithRelations): string {
    const upstreamName = domain.name.replace(/\./g, '_');
    const algorithm = domain.loadBalancer?.algorithm || 'round_robin';

    const algorithmDirectives: string[] = [];
    if (algorithm === 'least_conn') {
      algorithmDirectives.push('least_conn;');
    } else if (algorithm === 'ip_hash') {
      algorithmDirectives.push('ip_hash;');
    }

    const servers = domain.upstreams.map((u) =>
      `server ${u.host}:${u.port} weight=${u.weight} max_fails=${u.maxFails} fail_timeout=${u.failTimeout}s;`
    ).join('\n    ');

    // Calculate keepalive connections: 10 connections per backend
    const keepaliveConnections = domain.upstreams.length * 10;

    let upstreamBlocks = `
upstream ${upstreamName}_backend {
    ${algorithmDirectives.join('\n    ')}
    ${algorithmDirectives.length > 0 ? '\n    ' : ''}${servers}
    
    # Keepalive connections - 10 per backend (${domain.upstreams.length} backends)
    keepalive ${keepaliveConnections};
}
`;

    // Generate upstream blocks for custom locations
    if (domain.customLocations && typeof domain.customLocations === 'object') {
      try {
        const locations = Array.isArray(domain.customLocations) 
          ? domain.customLocations 
          : (domain.customLocations as any).locations || [];

        locations.forEach((loc: any) => {
          if (isAcmeHttp01Location(String(loc?.path || ''))) {
            return;
          }

          // Skip if config already contains proxy_pass or grpc_pass (user manages their own upstream)
          const hasProxyDirective = loc.config && (
            loc.config.includes('proxy_pass') || 
            loc.config.includes('grpc_pass')
          );
          
          if (hasProxyDirective) {
            return; // Skip upstream generation
          }

          // Only generate upstream if we have valid upstreams with non-empty hosts
          if (loc.upstreams && Array.isArray(loc.upstreams) && loc.upstreams.length > 0) {
            const validUpstreams = loc.upstreams.filter((u: any) => u.host && u.host.trim() !== '');
            
            if (validUpstreams.length === 0) {
              return; // Skip if no valid upstreams
            }

            const locationUpstreamName = `${domain.name.replace(/\./g, '_')}_${loc.path.replace(/[^a-zA-Z0-9]/g, '_')}`;
            const locationServers = validUpstreams.map((u: any) =>
              `server ${u.host}:${u.port} weight=${u.weight || 1} max_fails=${u.maxFails || 3} fail_timeout=${u.failTimeout || 10}s;`
            ).join('\n    ');

            upstreamBlocks += `
upstream ${locationUpstreamName}_backend {
    ${algorithmDirectives.join('\n    ')}
    ${algorithmDirectives.length > 0 ? '\n    ' : ''}${locationServers}
    
    keepalive ${validUpstreams.length * 10};
}
`;
          }
        });
      } catch (error) {
        logger.error('Failed to generate custom location upstreams:', error);
      }
    }

    return upstreamBlocks;
  }

  /**
   * Generate HTTP server block (always present)
   */
  private async generateHttpServerBlock(domain: DomainWithRelations): Promise<string> {
    const upstreamName = domain.name.replace(/\./g, '_');
    const hasHttpsUpstream = domain.upstreams.some((u) => u.protocol === 'https');
    const upstreamProtocol = hasHttpsUpstream ? 'https' : 'http';

    // Generate Real IP block
    const realIpBlock = await this.generateRealIpBlock(domain);

    // SSL is only active when enabled AND a certificate exists (avoids redirect to broken HTTPS)
    const sslActive = Boolean(domain.sslEnabled && domain.sslCertificate);

    // SSL vhosts redirect ordinary HTTP to HTTPS. The ACME path stays on
    // port 80; a server-level return would run before that location.
    if (sslActive) {
      return `
server {
    listen 80;
    server_name ${domain.name};

${realIpBlock}
    # No acl-rules.conf here. That file's URL rules are exact or regex
    # locations, which would win over the redirect and answer HTTP themselves
    # (often 404 from the default root). IP and URL rules still apply on HTTPS.
    # Serve the HTTP-01 token here. A server-level return runs before
    # location matching and would redirect this path to HTTPS, where
    # location / proxies it to the upstream.
${acmeChallengeLocationBlock()}

    location ^~ / {
        return 301 https://$server_name$request_uri;
    }
}
`;
    }

    // Generate Access Lists block
    const accessListsBlock = this.generateAccessListsBlock(domain);

    // Client max body size
    const clientMaxBodySize = this.getClientMaxBodySize(domain);

    const gateway = await this.generateAccessGatewayNginx(domain);
    const customLocations = this.generateCustomLocations(domain, gateway.authDirectives);

    // HTTP server with full proxy configuration
    return `
server {
    listen 80;
    server_name ${domain.name};

${realIpBlock}
${accessListsBlock}
    # Include ACL rules (IP whitelist/blacklist)
    include /etc/nginx/conf.d/acl-rules.conf;

    # HTTP-01 token, served from the webroot rather than the upstream.
${acmeChallengeLocationBlock()}

    # Maximum request body size
    client_max_body_size ${clientMaxBodySize}M;

${this.generateModsecurityCrowdsecServerBlock(domain)}
    access_log /var/log/nginx/${domain.name}_access.log main;
    error_log /var/log/nginx/${domain.name}_error.log warn;

${gateway.locations}
${customLocations}
    location / {
        ${gateway.authDirectives}${this.generateLimitLocationDirectives(domain)}${this.generateProxyHeaders(domain)}${gateway.userHeader}
        proxy_pass ${upstreamProtocol}://${upstreamName}_backend;

        ${this.generateHttpsBackendSettings(domain)}

        ${this.generateHealthCheckSettings(domain)}
    }

    location /nginx_health {
        access_log off;
        return 200 "healthy\\n";
        add_header Content-Type text/plain;
    }
}
`;
  }

  /**
   * Generate HTTPS server block (only if SSL enabled)
   */
  private async generateHttpsServerBlock(domain: DomainWithRelations): Promise<string> {
    if (!domain.sslEnabled || !domain.sslCertificate) {
      return '';
    }

    const upstreamName = domain.name.replace(/\./g, '_');
    const hasHttpsUpstream = domain.upstreams.some((u) => u.protocol === 'https');
    const upstreamProtocol = hasHttpsUpstream ? 'https' : 'http';

    // Generate Real IP block
    const realIpBlock = await this.generateRealIpBlock(domain);
    
    // Generate HSTS header if enabled
    const hstsHeader = domain.hstsEnabled 
      ? 'add_header Strict-Transport-Security "max-age=31536000; includeSubDomains; preload" always;'
      : 'add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;';
    
    // HTTP/2: nginx ≥1.25.1 deprecates `listen ... http2` in favor of `http2 on;`
    const useHttp2 = domain.http2Enabled !== false;
    const http2Mode = useHttp2 ? await this.getHttp2ListenMode() : null;
    const listenHttp2Suffix = http2Mode === 'listen' ? ' http2' : '';
    const http2DirectiveLine = http2Mode === 'directive' ? '\n    http2 on;' : '';
    
    const gateway = await this.generateAccessGatewayNginx(domain);
    // Generate custom locations if configured (inherit gateway auth when enabled)
    const customLocations = this.generateCustomLocations(domain, gateway.authDirectives);
    
    // Generate Access Lists block
    const accessListsBlock = this.generateAccessListsBlock(domain);

    // Client max body size
    const clientMaxBodySize = this.getClientMaxBodySize(domain);

    return `
server {
    listen 443 ssl${listenHttp2Suffix};${http2DirectiveLine}
    server_name ${domain.name};

${realIpBlock}
${accessListsBlock}
    # Include ACL rules (IP whitelist/blacklist)
    include /etc/nginx/conf.d/acl-rules.conf;

    # SSL Certificate Configuration
    ssl_certificate /etc/nginx/ssl/${domain.name}.crt;
    ssl_certificate_key /etc/nginx/ssl/${domain.name}.key;
    ${domain.sslCertificate.chain ? `ssl_trusted_certificate /etc/nginx/ssl/${domain.name}.chain.crt;` : ''}

    # SSL Security Settings
    ssl_protocols TLSv1.2 TLSv1.3;
    ssl_ciphers ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-ECDSA-AES256-GCM-SHA384:DHE-RSA-AES128-GCM-SHA256:DHE-DSS-AES128-GCM-SHA256:kEDH+AESGCM:ECDHE-RSA-AES128-SHA256:ECDHE-ECDSA-AES128-SHA256:ECDHE-RSA-AES128-SHA:ECDHE-ECDSA-AES128-SHA:ECDHE-RSA-AES256-SHA384:ECDHE-ECDSA-AES256-SHA384:ECDHE-RSA-AES256-SHA:ECDHE-ECDSA-AES256-SHA:DHE-RSA-AES128-SHA256:DHE-RSA-AES128-SHA:DHE-DSS-AES128-SHA256:DHE-RSA-AES256-SHA256:DHE-DSS-AES256-SHA:DHE-RSA-AES256-SHA:!aNULL:!eNULL:!EXPORT:!DES:!RC4:!3DES:!MD5:!PSK;
    ssl_prefer_server_ciphers on;
    ssl_session_cache shared:SSL:10m;
    ssl_session_timeout 10m;
${sslStaplingDirectives(domain.sslCertificate.certificate)}

    # Security Headers
    ${hstsHeader}
    add_header X-Frame-Options "SAMEORIGIN" always;
    add_header X-Content-Type-Options "nosniff" always;
    add_header X-XSS-Protection "1; mode=block" always;

    # Maximum request body size
    client_max_body_size ${clientMaxBodySize}M;

${this.generateModsecurityCrowdsecServerBlock(domain)}
    access_log /var/log/nginx/${domain.name}_ssl_access.log main;
    error_log /var/log/nginx/${domain.name}_ssl_error.log warn;

    # HTTP-01 token from the webroot. Proxying this path returns the upstream
    # page, which Let's Encrypt rejects.
${acmeChallengeLocationBlock()}
${gateway.locations}
${customLocations}
    location / {
        ${gateway.authDirectives}${gateway.userHeader}${domain.grpcEnabled ? this.generateGrpcLocationBlock(domain, upstreamName) : this.generateProxyLocationBlock(domain, upstreamName, upstreamProtocol)}
    }

    location /nginx_health {
        access_log off;
        return 200 "healthy\\n";
        add_header Content-Type text/plain;
    }
}
`;
  }

  /**
   * Access gateway: nginx auth_request → Warden verify + /_warden/ login UI
   */
  private async generateAccessGatewayNginx(
    domain: DomainWithRelations
  ): Promise<{ locations: string; authDirectives: string; userHeader: string }> {
    try {
      const policy = await resolvePolicy(AuthRequirementTarget.access_gateway, domain.id);
      if (!policy) {
        return { locations: '', authDirectives: '', userHeader: '' };
      }
    } catch {
      return { locations: '', authDirectives: '', userHeader: '' };
    }

    const apiPort = parseInt(process.env.WARDEN_API_PORT || process.env.PORT || '3001', 10) || 3001;
    return {
      authDirectives: `auth_request /_warden_auth;
        error_page 401 = @warden_auth_login;
        auth_request_set $warden_user $upstream_http_x_warden_user;
        `,
      userHeader: `proxy_set_header X-Warden-User $warden_user;
        `,
      locations: `
    # Nginx Warden access gateway
    location = /_warden_auth {
        internal;
        proxy_pass http://127.0.0.1:${apiPort}/api/identity/gateway/verify;
        proxy_pass_request_body off;
        proxy_set_header Content-Length "";
        proxy_set_header Cookie $http_cookie;
        proxy_set_header X-Original-URI $request_uri;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Real-IP $remote_addr;
    }

    location @warden_auth_login {
        return 302 /_warden/login?rd=$scheme://$host$request_uri;
    }

    location ^~ /_warden/ {
        proxy_pass http://127.0.0.1:${apiPort}/api/identity/gateway/;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header Cookie $http_cookie;
        proxy_set_header Content-Type $content_type;
    }
`,
    };
  }

  /**
   * Generate Real IP configuration block
   * Supports Cloudflare IP ranges (auto-fetched) and custom CIDRs
   */
  private async generateRealIpBlock(domain: DomainWithRelations): Promise<string> {
    if (!domain.realIpEnabled) {
      return '';
    }

    const lines: string[] = [];
    lines.push('    # Real IP Configuration');

    // Cloudflare IP ranges (fetched from Cloudflare or fallback)
    if (domain.realIpCloudflare) {
      try {
        const cloudflareIPs = await cloudflareIpsService.getCloudflareIPs();
        cloudflareIPs.forEach(ip => {
          lines.push(`    set_real_ip_from ${ip};`);
        });
      } catch (error) {
        logger.error('Failed to get Cloudflare IPs, skipping Real IP config', error);
        logger.error('Failed to fetch Cloudflare IPs for Real IP configuration, disabling Real IP for this domain', error);
        return '';
      }
    }

    // Custom CIDR ranges
    if (domain.realIpCustomCidrs && domain.realIpCustomCidrs.length > 0) {
      domain.realIpCustomCidrs.forEach(cidr => {
        lines.push(`    set_real_ip_from ${cidr};`);
      });
    }

    // Set the header to use for real IP
    lines.push('    real_ip_header X-Forwarded-For;');
    lines.push('    real_ip_recursive on;');
    lines.push('');

    return lines.join('\n');
  }

  /**
   * Generate Access Lists includes for a domain
   */
  private generateAccessListsBlock(domain: DomainWithRelations): string {
    // Check if domain has access lists
    if (!domain.accessLists || domain.accessLists.length === 0) {
      return '';
    }

    const lines: string[] = [];
    lines.push('    # Access Lists Configuration');

    // Include each enabled access list
    domain.accessLists
      .filter(al => al.enabled && al.accessList.enabled)
      .forEach(al => {
        const configFile = `/etc/nginx/access-lists/${al.accessList.name}.conf`;
        lines.push(`    include ${configFile};`);
      });

    lines.push('');
    return lines.join('\n');
  }

  /**
   * Generate proxy headers for passing client information to backend
   * Includes WebSocket support by default
   */
  private generateProxyHeaders(domain: DomainWithRelations): string {
    return `proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        
        # WebSocket support
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        
        # WebSocket timeout settings
        proxy_read_timeout 86400s;
        proxy_send_timeout 86400s;`;
  }

  /**
   * Generate HTTPS backend settings if upstream uses HTTPS
   */
  private generateHttpsBackendSettings(domain: DomainWithRelations): string {
    const hasHttpsUpstream = domain.upstreams.some((u) => u.protocol === 'https');

    if (!hasHttpsUpstream) {
      return '';
    }

    const shouldVerify = domain.upstreams.some(
      (u) => u.protocol === 'https' && u.sslVerify
    );

    return `
        # HTTPS Backend Settings
        ${shouldVerify ? 'proxy_ssl_verify on;' : 'proxy_ssl_verify off;'}
        proxy_ssl_server_name on;
        proxy_ssl_name ${domain.name};
        proxy_ssl_protocols TLSv1 TLSv1.1 TLSv1.2 TLSv1.3;
        `;
  }

  /**
   * Generate health check settings for HTTP/HTTPS proxy
   */
  private generateHealthCheckSettings(domain: DomainWithRelations): string {
    if (!domain.loadBalancer?.healthCheckEnabled) {
      return '';
    }

    return `
        # Health check settings
        proxy_next_upstream error timeout http_502 http_503 http_504;
        proxy_next_upstream_tries 3;
        proxy_next_upstream_timeout ${domain.loadBalancer.healthCheckTimeout}s;
        `;
  }

  /**
   * Generate health check settings for gRPC
   */
  private generateGrpcHealthCheckSettings(domain: DomainWithRelations): string {
    if (!domain.loadBalancer?.healthCheckEnabled) {
      return '';
    }

    return `
        # gRPC Health check settings
        grpc_next_upstream error timeout http_502 http_503 http_504;
        grpc_next_upstream_tries 3;
        grpc_next_upstream_timeout ${domain.loadBalancer.healthCheckTimeout}s;
        `;
  }

  /**
   * Generate proxy_pass directive
   */
  private generateProxyPass(domain: DomainWithRelations, upstreamName: string, protocol: string): string {
    return `proxy_pass ${protocol}://${upstreamName}_backend;`;
  }

  /**
   * Generate grpc_pass directive with proper scheme
   * Note: Only grpc_pass directive exists. Use grpc:// or grpcs:// scheme for protocol
   */
  private generateGrpcPass(domain: DomainWithRelations, upstreamName: string): string {
    const hasHttpsUpstream = domain.upstreams.some((u) => u.protocol === 'https');
    const grpcScheme = hasHttpsUpstream ? 'grpcs://' : 'grpc://';
    return `grpc_pass ${grpcScheme}${upstreamName}_backend;`;
  }

  /**
   * Generate complete gRPC location block with SSL settings
   */
  private generateGrpcLocationBlock(domain: DomainWithRelations, upstreamName: string): string {
    const hasHttpsUpstream = domain.upstreams.some((u) => u.protocol === 'https');
    const grpcScheme = hasHttpsUpstream ? 'grpcs://' : 'grpc://';
    
    const shouldVerify = domain.upstreams.some(
      (u) => u.protocol === 'https' && u.sslVerify
    );

    // gRPC SSL settings (if using HTTPS/TLS backend)
    let sslSettings = '';
    if (hasHttpsUpstream) {
      sslSettings = `
        # gRPC SSL Backend Settings
        ${shouldVerify ? 'grpc_ssl_verify on;' : 'grpc_ssl_verify off;'}
        grpc_ssl_server_name on;
        grpc_ssl_name ${domain.name};
        grpc_ssl_protocols TLSv1.2 TLSv1.3;`;
    }

    // gRPC timeout and error handling (equivalent to proxy_next_upstream)
    // Note: grpc_next_upstream valid values: error, timeout, invalid_header, http_500, http_502, http_503, http_504, http_403, http_404, http_429, non_idempotent, off
    let healthCheckSettings = '';
    if (domain.loadBalancer?.healthCheckEnabled) {
      healthCheckSettings = `
        # gRPC error handling and failover
        grpc_next_upstream error timeout http_502 http_503 http_504;
        grpc_next_upstream_tries 3;
        grpc_next_upstream_timeout ${domain.loadBalancer.healthCheckTimeout}s;`;
    }

    // gRPC timeouts (equivalent to proxy timeouts)
    const timeoutSettings = `
        # gRPC timeouts
        grpc_connect_timeout 60s;
        grpc_send_timeout 60s;
        grpc_read_timeout 60s;`;

    return `${this.generateLimitLocationDirectives(domain)}        # gRPC Configuration
        grpc_pass ${grpcScheme}${upstreamName}_backend;
${sslSettings}
${timeoutSettings}
${healthCheckSettings}`;
  }

  /**
   * Generate complete proxy location block with SSL settings
   */
  private generateProxyLocationBlock(domain: DomainWithRelations, upstreamName: string, protocol: string): string {
    return `${this.generateLimitLocationDirectives(domain)}${this.generateProxyHeaders(domain)}
        
        # Proxy Configuration
        proxy_pass ${protocol}://${upstreamName}_backend;

        ${this.generateHttpsBackendSettings(domain)}

        ${this.generateHealthCheckSettings(domain)}`;
  }

  /**
   * Generate custom location blocks
   */
  private generateCustomLocations(
    domain: DomainWithRelations,
    authDirectives = ''
  ): string {
    const portalApiBlock = this.generateWardenPortalApiLocation(domain);
    const gatewayAuth = authDirectives
      ? `${authDirectives}proxy_set_header X-Warden-User $warden_user;
        `
      : '';

    if (!domain.customLocations || typeof domain.customLocations !== 'object') {
      return portalApiBlock;
    }

    try {
      const locations = Array.isArray(domain.customLocations) 
        ? domain.customLocations 
        : (domain.customLocations as any).locations || [];

      if (locations.length === 0) {
        return portalApiBlock;
      }

      const ordered = sortLocationsLongestFirst(
        locations.filter((loc: any) => {
          if (!loc || !loc.path) return false;
          if (isAcmeHttp01Location(String(loc.path))) {
            logger.warn(
              `Custom location ${loc.path} matches ACME HTTP-01 and is omitted so the challenge is served from the webroot`
            );
            return false;
          }
          return true;
        })
      );

      const customBlocks = ordered.map((loc: any) => {
        const { path: locPathRaw, useUpstream, upstreamType, upstreams, config } = loc;
        const locPath = locPathRaw;
        const locationMatch = nginxLocationMatch(locPath);
        
        // Case 1: User disabled upstream (useUpstream = false) - use custom config only
        if (useUpstream === false) {
          if (!config || config.trim() === '') {
            logger.warn(`Custom location ${locPath} has no config and upstream disabled, skipping`);
            return '';
          }
          
          return `
    location ${locationMatch} {
        ${gatewayAuth}${config}
    }`;
        }

        // Case 2: User enabled upstream (useUpstream = true) - generate upstream-based config
        if (useUpstream === true) {
          // Validate that upstreams exist and have valid hosts
          if (!upstreams || !Array.isArray(upstreams) || upstreams.length === 0) {
            logger.warn(`Custom location ${locPath} has upstream enabled but no upstreams defined, skipping`);
            return '';
          }

          const validUpstreams = upstreams.filter((u: any) => u.host && u.host.trim() !== '');
          if (validUpstreams.length === 0) {
            logger.warn(`Custom location ${locPath} has no valid upstream hosts, skipping`);
            return '';
          }

          const locationUpstreamName = `${domain.name.replace(/\./g, '_')}_${locPath.replace(/[^a-zA-Z0-9]/g, '_')}`;
          
          // Determine directive based on type
          // Important: Add trailing slash (/) to strip location path before proxying
          let proxyDirective = '';
          if (upstreamType === 'grpc_pass') {
            proxyDirective = `grpc_pass grpc://${locationUpstreamName}_backend/;`;
          } else if (upstreamType === 'grpcs_pass') {
            proxyDirective = `grpc_pass grpcs://${locationUpstreamName}_backend/;`;
          } else {
            const hasHttpsUpstream = upstreams?.some((u: any) => u.protocol === 'https');
            const protocol = hasHttpsUpstream ? 'https' : 'http';
            proxyDirective = `proxy_pass ${protocol}://${locationUpstreamName}_backend/;`;
          }

          return `
    location ${locationMatch} {
        ${gatewayAuth}${this.generateProxyHeaders(domain)}
        ${proxyDirective}
        ${config ? '\n        ' + config : ''}
    }`;
        }

        // Case 3: Legacy - no useUpstream field (backward compatibility)
        // Check if config already contains proxy_pass or grpc_pass
        const hasProxyDirective = config && (
          config.includes('proxy_pass') || 
          config.includes('grpc_pass')
        );

        if (hasProxyDirective) {
          return `
    location ${locationMatch} {
        ${gatewayAuth}${config}
    }`;
        }

        // Generate upstream-based config if upstreams exist
        if (upstreams && Array.isArray(upstreams) && upstreams.length > 0) {
          const validUpstreams = upstreams.filter((u: any) => u.host && u.host.trim() !== '');
          if (validUpstreams.length > 0) {
            const locationUpstreamName = `${domain.name.replace(/\./g, '_')}_${locPath.replace(/[^a-zA-Z0-9]/g, '_')}`;
            
            // Add trailing slash (/) to strip location path before proxying
            let proxyDirective = '';
            if (upstreamType === 'grpc_pass') {
              proxyDirective = `grpc_pass grpc://${locationUpstreamName}_backend/;`;
            } else if (upstreamType === 'grpcs_pass') {
              proxyDirective = `grpc_pass grpcs://${locationUpstreamName}_backend/;`;
            } else {
              const hasHttpsUpstream = upstreams?.some((u: any) => u.protocol === 'https');
              const protocol = hasHttpsUpstream ? 'https' : 'http';
              proxyDirective = `proxy_pass ${protocol}://${locationUpstreamName}_backend/;`;
            }

            return `
    location ${locationMatch} {
        ${gatewayAuth}${this.generateProxyHeaders(domain)}
        ${proxyDirective}
        ${config ? '\n        ' + config : ''}
    }`;
          }
        }

        // Fallback: just use config if provided
        if (config && config.trim() !== '') {
          return `
    location ${locationMatch} {
        ${gatewayAuth}${config}
    }`;
        }

        logger.warn(`Custom location ${locPath} has no valid configuration, skipping`);
        return '';
      }).filter((loc: string) => loc !== '').join('\n');

      return `${portalApiBlock}${customBlocks}`;
    } catch (error) {
      logger.error('Failed to generate custom locations:', error);
      return portalApiBlock;
    }
  }

  /**
   * When this domain is the admin portal (hostname in portal access origins, or
   * upstream is local UI :8088), proxy /api → Warden backend so the SPA can use
   * same-origin /api instead of :3001 (not exposed through the reverse proxy).
   */
  private generateWardenPortalApiLocation(domain: DomainWithRelations): string {
    if (!this.shouldExposeWardenApiPath(domain)) {
      return '';
    }

    const existing = Array.isArray(domain.customLocations)
      ? domain.customLocations
      : (domain.customLocations as any)?.locations || [];
    if (
      Array.isArray(existing) &&
      existing.some((loc: any) => {
        const p = String(loc?.path || '')
          .replace(/\/+$/, '')
          .toLowerCase();
        return p === '/api';
      })
    ) {
      return '';
    }

    const apiPort = parseInt(process.env.WARDEN_API_PORT || process.env.PORT || '3001', 10) || 3001;
    return `
    # Nginx Warden admin API (same-origin /api for reverse-proxied UI)
    location ^~ /api {
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Authorization $http_authorization;
        proxy_pass http://127.0.0.1:${apiPort};
        proxy_read_timeout 300s;
        proxy_send_timeout 300s;
    }
`;
  }

  private shouldExposeWardenApiPath(domain: DomainWithRelations): boolean {
    try {
      const origins = getMergedCorsOrigins();
      if (
        origins.some((o) => {
          try {
            return new URL(o).hostname.toLowerCase() === domain.name.toLowerCase();
          } catch {
            return false;
          }
        })
      ) {
        return true;
      }
    } catch {
      /* cache may be empty during early boot */
    }

    const uiPort = parseInt(process.env.WARDEN_UI_PORT || '8088', 10) || 8088;
    return (domain.upstreams || []).some((u) => {
      const host = String(u.host || '').toLowerCase();
      const local =
        host === '127.0.0.1' ||
        host === 'localhost' ||
        host === '::1' ||
        host === '[::1]';
      return local && Number(u.port) === uiPort;
    });
  }

  /**
   * Delete nginx configuration for a domain
   */
  async deleteConfig(domainName: string): Promise<void> {
    const configPath = path.join(this.sitesAvailable, `${domainName}.conf`);
    const enabledPath = path.join(this.sitesEnabled, `${domainName}.conf`);

    try {
      await fs.unlink(enabledPath).catch(() => {});
      await fs.unlink(configPath).catch(() => {});
      logger.info(`Nginx configuration deleted for ${domainName}`);
    } catch (error) {
      logger.error(`Failed to delete nginx config for ${domainName}:`, error);
    }
  }

  /**
   * Enable configuration by creating symlink
   */
  async enableConfig(domainName: string): Promise<void> {
    const configPath = path.join(this.sitesAvailable, `${domainName}.conf`);
    const enabledPath = path.join(this.sitesEnabled, `${domainName}.conf`);

    try {
      await fs.unlink(enabledPath).catch(() => {});
      await fs.symlink(configPath, enabledPath);
      logger.info(`Nginx configuration enabled for ${domainName}`);
    } catch (error) {
      logger.error(`Failed to enable config for ${domainName}:`, error);
      throw error;
    }
  }
}

// Export singleton instance
export const nginxConfigService = new NginxConfigService();