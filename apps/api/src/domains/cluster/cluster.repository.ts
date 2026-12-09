import prisma from '../../config/database';
import { SlaveNode, SlaveNodeResponse, SyncConfigData, SyncKeepalived } from './cluster.types';

/**
 * Cluster Repository - Database operations for slave nodes
 */
export class ClusterRepository {
  /**
   * Find slave node by name
   */
  async findByName(name: string): Promise<SlaveNode | null> {
    return prisma.slaveNode.findUnique({
      where: { name }
    });
  }

  /**
   * Find slave node by ID
   */
  async findById(id: string): Promise<SlaveNodeResponse | null> {
    return prisma.slaveNode.findUnique({
      where: { id },
      select: {
        id: true,
        name: true,
        host: true,
        port: true,
        status: true,
        syncEnabled: true,
        syncInterval: true,
        lastSeen: true,
        configHash: true,
        createdAt: true,
        updatedAt: true
        // DO NOT return apiKey
      }
    });
  }

  /**
   * Find slave node by API key
   */
  async findByApiKey(apiKey: string): Promise<Pick<SlaveNode, 'id' | 'name' | 'host' | 'port' | 'syncEnabled'> | null> {
    return prisma.slaveNode.findFirst({
      where: { apiKey },
      select: {
        id: true,
        name: true,
        host: true,
        port: true,
        syncEnabled: true
      }
    });
  }

  /**
   * Create new slave node
   */
  async create(data: {
    name: string;
    host: string;
    port: number;
    syncInterval: number;
    apiKey: string;
    syncEnabled: boolean;
    status: string;
  }): Promise<SlaveNode> {
    return prisma.slaveNode.create({
      data: {
        ...data,
        status: data.status as any
      }
    });
  }

  /**
   * Get all slave nodes (without API keys)
   */
  async findAll(): Promise<SlaveNodeResponse[]> {
    return prisma.slaveNode.findMany({
      orderBy: {
        createdAt: 'desc'
      },
      select: {
        id: true,
        name: true,
        host: true,
        port: true,
        status: true,
        syncEnabled: true,
        syncInterval: true,
        lastSeen: true,
        configHash: true,
        createdAt: true,
        updatedAt: true
        // DO NOT return apiKey
      }
    });
  }

  /**
   * Delete slave node
   */
  async delete(id: string): Promise<void> {
    await prisma.slaveNode.delete({
      where: { id }
    });
  }

  /**
   * Update slave node last seen timestamp
   */
  async updateLastSeen(id: string, lastSeen: Date = new Date()): Promise<void> {
    await prisma.slaveNode.update({
      where: { id },
      data: { lastSeen }
    }).catch(() => {}); // Don't fail if update fails
  }

  /**
   * Update slave node last seen timestamp and status
   */
  async updateLastSeenAndStatus(
    id: string,
    lastSeen: Date = new Date(),
    status: 'online' | 'offline' = 'online'
  ): Promise<void> {
    await prisma.slaveNode.update({
      where: { id },
      data: { lastSeen, status }
    }).catch(() => {}); // Don't fail if update fails
  }

  /**
   * Update slave node config hash
   */
  async updateConfigHash(id: string, configHash: string): Promise<void> {
    await prisma.slaveNode.update({
      where: { id },
      data: { configHash }
    }).catch(() => {}); // Don't fail if update fails
  }

  /**
   * Find stale nodes (not seen in X minutes)
   */
  async findStaleNodes(minutesAgo: number = 5): Promise<Array<{ id: string; name: string; lastSeen: Date | null }>> {
    const thresholdTime = new Date(Date.now() - minutesAgo * 60 * 1000);

    return prisma.slaveNode.findMany({
      where: {
        status: 'online',
        lastSeen: {
          lt: thresholdTime
        }
      },
      select: {
        id: true,
        name: true,
        lastSeen: true
      }
    });
  }

  /**
   * Mark nodes as offline
   */
  async markNodesOffline(nodeIds: string[]): Promise<void> {
    await prisma.slaveNode.updateMany({
      where: {
        id: {
          in: nodeIds
        }
      },
      data: {
        status: 'offline'
      }
    });
  }

  /**
   * Collect sync configuration data
   */
  async collectSyncData(): Promise<SyncConfigData> {
    const domains = await prisma.domain.findMany({
      include: {
        upstreams: true,
        loadBalancer: true
      }
    });

    const ssl = await prisma.sSLCertificate.findMany({
      include: {
        domain: true
      }
    });

    const modsecCRS = await prisma.modSecCRSRule.findMany();
    const modsecCustom = await prisma.modSecRule.findMany();
    const acl = await prisma.aclRule.findMany();
    const users = await prisma.user.findMany();

    // Get Network Load Balancers
    const networkLoadBalancers = await this.getAllNetworkLoadBalancersForSync();

    const sc = await prisma.systemConfig.findFirst();

    const authProviders = await prisma.authProviderConfig.findMany({
      orderBy: [{ priority: 'asc' }, { name: 'asc' }],
    });
    const authPolicies = await prisma.authPolicy.findMany({
      include: { providers: { include: { provider: true } } },
      orderBy: { slug: 'asc' },
    });
    const domainById = new Map(
      (await prisma.domain.findMany({ select: { id: true, name: true } })).map((d) => [
        d.id,
        d.name,
      ])
    );
    const abuseSettings = await prisma.authAbuseSettings.findFirst();

    return {
      // Domains (NO timestamps, NO IDs)
      domains: domains.map(d => ({
        name: d.name,
        status: d.status,
        sslEnabled: d.sslEnabled,
        modsecEnabled: d.modsecEnabled,
        realIpEnabled: d.realIpEnabled,
        realIpCloudflare: d.realIpCloudflare,
        realIpCustomCidrs: d.realIpCustomCidrs,
        hstsEnabled: d.hstsEnabled,
        http2Enabled: d.http2Enabled,
        grpcEnabled: d.grpcEnabled,
        clientMaxBodySize: d.clientMaxBodySize,
        customLocations: d.customLocations ?? null,
        limitReqPerMinute: d.limitReqPerMinute,
        limitReqBurst: d.limitReqBurst,
        limitConnPerAddr: d.limitConnPerAddr,
        modsecEngineMode: d.modsecEngineMode,
        crowdsecNginxEnabled: d.crowdsecNginxEnabled,
        crowdsecAppsecEnabled: d.crowdsecAppsecEnabled,
        sslExpiry: d.sslExpiry ? d.sslExpiry.toISOString() : null,
        upstreams: d.upstreams.map(u => ({
          host: u.host,
          port: u.port,
          protocol: u.protocol,
          sslVerify: u.sslVerify,
          weight: u.weight,
          maxFails: u.maxFails,
          failTimeout: u.failTimeout
        })),
        loadBalancer: d.loadBalancer ? {
          algorithm: d.loadBalancer.algorithm,
          healthCheckEnabled: d.loadBalancer.healthCheckEnabled,
          healthCheckPath: d.loadBalancer.healthCheckPath,
          healthCheckInterval: d.loadBalancer.healthCheckInterval,
          healthCheckTimeout: d.loadBalancer.healthCheckTimeout
        } : null
      })),

      // SSL Certificates (NO timestamps, NO IDs)
      sslCertificates: ssl.map(s => ({
        domainName: s.domain?.name,
        commonName: s.commonName,
        sans: s.sans,
        issuer: s.issuer,
        certificate: s.certificate,
        privateKey: s.privateKey,
        chain: s.chain,
        autoRenew: s.autoRenew,
        acmeProvider: (s as any).acmeProvider || null,
        validFrom: s.validFrom.toISOString(),
        validTo: s.validTo.toISOString()
      })),

      // ModSecurity CRS Rules (NO timestamps, NO IDs)
      modsecCRSRules: modsecCRS.map(r => ({
        ruleFile: r.ruleFile,
        name: r.name,
        category: r.category,
        description: r.description || '',
        enabled: r.enabled,
        paranoia: r.paranoia
      })),

      // ModSecurity Custom Rules (NO timestamps, NO IDs)
      modsecCustomRules: modsecCustom.map(r => ({
        name: r.name,
        category: r.category,
        ruleContent: r.ruleContent,
        description: r.description,
        enabled: r.enabled
      })),

      // ACL (NO timestamps, NO IDs)
      aclRules: acl.map(a => ({
        name: a.name,
        type: a.type,
        conditionField: a.conditionField,
        conditionOperator: a.conditionOperator,
        conditionValue: a.conditionValue,
        action: a.action,
        enabled: a.enabled
      })),

      // Users (NO timestamps, NO IDs, keep password hashes + IdP linkage)
      users: users.map(u => ({
        email: u.email,
        username: u.username,
        fullName: u.fullName,
        password: u.password, // Already hashed; null for external IdP
        role: u.role,
        status: u.status,
        authProvider: u.authProvider,
        externalId: u.externalId,
        externalGroups: u.externalGroups ?? [],
      })),

      // Network Load Balancers (NO timestamps, NO IDs)
      networkLoadBalancers: networkLoadBalancers.map(nlb => ({
        name: nlb.name,
        description: nlb.description || undefined,
        port: nlb.port,
        protocol: nlb.protocol,
        algorithm: nlb.algorithm,
        enabled: nlb.enabled,
        proxyTimeout: nlb.proxyTimeout,
        proxyConnectTimeout: nlb.proxyConnectTimeout,
        proxyNextUpstream: nlb.proxyNextUpstream,
        proxyNextUpstreamTimeout: nlb.proxyNextUpstreamTimeout,
        proxyNextUpstreamTries: nlb.proxyNextUpstreamTries,
        healthCheckEnabled: nlb.healthCheckEnabled,
        healthCheckInterval: nlb.healthCheckInterval,
        healthCheckTimeout: nlb.healthCheckTimeout,
        healthCheckRises: nlb.healthCheckRises,
        healthCheckFalls: nlb.healthCheckFalls,
        upstreams: nlb.upstreams.map(u => ({
          host: u.host,
          port: u.port,
          weight: u.weight,
          maxFails: u.maxFails,
          failTimeout: u.failTimeout,
          maxConns: u.maxConns,
          backup: u.backup,
          down: u.down,
        })),
      })),

      // hostFlagOverrides stays on this node. Do not add it to the sync payload.
      keepalived: {
        enabled: sc?.keepalivedEnabled ?? false,
        virtualIp: sc?.keepalivedVirtualIp ?? null,
        vrrpInterface: sc?.keepalivedVrrpInterface ?? null,
        routerId: sc?.keepalivedRouterId ?? 51,
        authPass: sc?.keepalivedAuthPass ?? null,
        priorityMaster: sc?.keepalivedPriorityMaster ?? 150,
        priorityBackup: sc?.keepalivedPriorityBackup ?? 100,
      } as SyncKeepalived,

      // Identity / multi-IdP (NO timestamps, NO IDs — gateway policies keyed by domain name)
      authProviders: authProviders.map((p) => ({
        type: p.type,
        name: p.name,
        enabled: p.enabled,
        isSystem: p.isSystem,
        priority: p.priority,
        config: (p.config as Record<string, unknown>) || {},
      })),
      authPolicies: authPolicies
        .map((policy) => {
          const domainName = policy.domainId ? domainById.get(policy.domainId) ?? null : null;
          // Normalize gateway slugs to domain name so master/slave hashes match
          // (DB slug embeds local domain IDs which differ per node).
          const slug =
            policy.target === 'access_gateway' && domainName
              ? `gateway:${domainName}`
              : policy.slug;
          return {
            name: policy.name,
            slug,
            target: policy.target,
            domainName,
            enabled: policy.enabled,
            requireMfa: policy.requireMfa,
            groupAllow: policy.groupAllow,
            groupDeny: policy.groupDeny,
            sessionTtlMinutes: policy.sessionTtlMinutes,
            description: policy.description,
            providers: policy.providers.map((link) => ({
              type: link.provider.type,
              name: link.provider.name,
            })),
          };
        })
        .sort((a, b) => a.slug.localeCompare(b.slug)),
      authAbuseSettings: abuseSettings
        ? {
            maxFailuresPerUser: abuseSettings.maxFailuresPerUser,
            userLockMinutes: abuseSettings.userLockMinutes,
            maxFailuresPerIp: abuseSettings.maxFailuresPerIp,
            ipBanEnabled: abuseSettings.ipBanEnabled,
            ipFirewallBanAfter: abuseSettings.ipFirewallBanAfter,
            maxFailuresBeforeAuthDisable: abuseSettings.maxFailuresBeforeAuthDisable,
            authCircuitMinutes: abuseSettings.authCircuitMinutes,
            windowMinutes: abuseSettings.windowMinutes,
            // Do not sync live circuit-open timestamp — keep hash stable / node-local
            authDisabledUntil: null,
          }
        : null,
    };
  }

  /**
   * Import sync configuration (upsert operations)
   */
  async importSyncConfig(config: SyncConfigData) {
    const results = {
      domains: 0,
      upstreams: 0,
      loadBalancers: 0,
      ssl: 0,
      modsecCRS: 0,
      modsecCustom: 0,
      acl: 0,
      users: 0,
      networkLoadBalancers: 0,
      nlbUpstreams: 0,
      keepalived: 0,
      authProviders: 0,
      authPolicies: 0,
      authAbuseSettings: 0,
      totalChanges: 0
    };

    // 1. Import Domains + Upstreams + Load Balancers
    if (config.domains && Array.isArray(config.domains)) {
      for (const domainData of config.domains) {
        const domain = await prisma.domain.upsert({
          where: { name: domainData.name },
          update: {
            status: domainData.status as any,
            sslEnabled: domainData.sslEnabled,
            modsecEnabled: domainData.modsecEnabled,
            realIpEnabled: domainData.realIpEnabled ?? false,
            realIpCloudflare: domainData.realIpCloudflare ?? false,
            realIpCustomCidrs: domainData.realIpCustomCidrs ?? [],
            hstsEnabled: domainData.hstsEnabled ?? false,
            http2Enabled: domainData.http2Enabled ?? true,
            grpcEnabled: domainData.grpcEnabled ?? false,
            clientMaxBodySize: domainData.clientMaxBodySize ?? undefined,
            customLocations: domainData.customLocations
              ? JSON.parse(JSON.stringify(domainData.customLocations))
              : undefined,
            limitReqPerMinute: domainData.limitReqPerMinute ?? 0,
            limitReqBurst: domainData.limitReqBurst ?? 20,
            limitConnPerAddr: domainData.limitConnPerAddr ?? 0,
            modsecEngineMode: (domainData.modsecEngineMode as any) ?? undefined,
            crowdsecNginxEnabled: domainData.crowdsecNginxEnabled ?? false,
            crowdsecAppsecEnabled: domainData.crowdsecAppsecEnabled ?? false,
            sslExpiry: domainData.sslExpiry ? new Date(domainData.sslExpiry) : undefined,
          },
          create: {
            name: domainData.name,
            status: domainData.status as any,
            sslEnabled: domainData.sslEnabled,
            modsecEnabled: domainData.modsecEnabled,
            realIpEnabled: domainData.realIpEnabled ?? false,
            realIpCloudflare: domainData.realIpCloudflare ?? false,
            realIpCustomCidrs: domainData.realIpCustomCidrs ?? [],
            hstsEnabled: domainData.hstsEnabled ?? false,
            http2Enabled: domainData.http2Enabled ?? true,
            grpcEnabled: domainData.grpcEnabled ?? false,
            clientMaxBodySize: domainData.clientMaxBodySize ?? undefined,
            customLocations: domainData.customLocations
              ? JSON.parse(JSON.stringify(domainData.customLocations))
              : undefined,
            limitReqPerMinute: domainData.limitReqPerMinute ?? 0,
            limitReqBurst: domainData.limitReqBurst ?? 20,
            limitConnPerAddr: domainData.limitConnPerAddr ?? 0,
            modsecEngineMode: (domainData.modsecEngineMode as any) ?? undefined,
            crowdsecNginxEnabled: domainData.crowdsecNginxEnabled ?? false,
            crowdsecAppsecEnabled: domainData.crowdsecAppsecEnabled ?? false,
            sslExpiry: domainData.sslExpiry ? new Date(domainData.sslExpiry) : undefined,
          }
        });
        results.domains++;

        // Import upstreams
        if (domainData.upstreams && Array.isArray(domainData.upstreams)) {
          await prisma.upstream.deleteMany({ where: { domainId: domain.id } });

          for (const upstream of domainData.upstreams) {
            await prisma.upstream.create({
              data: {
                domainId: domain.id,
                host: upstream.host,
                port: upstream.port,
                protocol: upstream.protocol || 'http',
                sslVerify: upstream.sslVerify !== false,
                weight: upstream.weight || 1,
                maxFails: upstream.maxFails || 3,
                failTimeout: upstream.failTimeout || 10
              }
            });
            results.upstreams++;
          }
        }

        // Import load balancer
        if (domainData.loadBalancer) {
          await prisma.loadBalancerConfig.upsert({
            where: { domainId: domain.id },
            update: {
              algorithm: domainData.loadBalancer.algorithm as any,
              healthCheckEnabled: domainData.loadBalancer.healthCheckEnabled,
              healthCheckPath: domainData.loadBalancer.healthCheckPath || undefined,
              healthCheckInterval: domainData.loadBalancer.healthCheckInterval,
              healthCheckTimeout: domainData.loadBalancer.healthCheckTimeout
            },
            create: {
              domainId: domain.id,
              algorithm: domainData.loadBalancer.algorithm as any,
              healthCheckEnabled: domainData.loadBalancer.healthCheckEnabled,
              healthCheckPath: domainData.loadBalancer.healthCheckPath || undefined,
              healthCheckInterval: domainData.loadBalancer.healthCheckInterval,
              healthCheckTimeout: domainData.loadBalancer.healthCheckTimeout
            }
          });
          results.loadBalancers++;
        }
      }
    }

    // 2. Import SSL Certificates
    if (config.sslCertificates && Array.isArray(config.sslCertificates)) {
      for (const sslData of config.sslCertificates) {
        const domain = await prisma.domain.findUnique({
          where: { name: sslData.domainName || '' }
        });

        if (!domain) continue;

        await prisma.sSLCertificate.upsert({
          where: { domainId: domain.id },
          update: {
            commonName: sslData.commonName,
            sans: sslData.sans || [],
            issuer: sslData.issuer,
            certificate: sslData.certificate,
            privateKey: sslData.privateKey,
            chain: sslData.chain,
            validFrom: sslData.validFrom ? new Date(sslData.validFrom) : new Date(),
            validTo: sslData.validTo ? new Date(sslData.validTo) : new Date(Date.now() + 90 * 24 * 60 * 60 * 1000),
            autoRenew: sslData.autoRenew || false,
            acmeProvider: (sslData.acmeProvider as any) || undefined,
          },
          create: {
            domainId: domain.id,
            commonName: sslData.commonName,
            sans: sslData.sans || [],
            issuer: sslData.issuer,
            certificate: sslData.certificate,
            privateKey: sslData.privateKey,
            chain: sslData.chain,
            validFrom: sslData.validFrom ? new Date(sslData.validFrom) : new Date(),
            validTo: sslData.validTo ? new Date(sslData.validTo) : new Date(Date.now() + 90 * 24 * 60 * 60 * 1000),
            autoRenew: sslData.autoRenew || false,
            acmeProvider: (sslData.acmeProvider as any) || undefined,
          }
        });
        results.ssl++;
      }
    }

    // 3. Import ModSecurity CRS Rules
    if (config.modsecCRSRules && Array.isArray(config.modsecCRSRules)) {
      await prisma.modSecCRSRule.deleteMany({});

      for (const rule of config.modsecCRSRules) {
        await prisma.modSecCRSRule.create({
          data: {
            ruleFile: rule.ruleFile,
            name: rule.name,
            category: rule.category,
            description: rule.description || '',
            enabled: rule.enabled,
            paranoia: rule.paranoia || 1
          }
        });
        results.modsecCRS++;
      }
    }

    // 4. Import ModSecurity Custom Rules
    if (config.modsecCustomRules && Array.isArray(config.modsecCustomRules)) {
      await prisma.modSecRule.deleteMany({});

      for (const rule of config.modsecCustomRules) {
        await prisma.modSecRule.create({
          data: {
            name: rule.name,
            category: rule.category,
            ruleContent: rule.ruleContent,
            enabled: rule.enabled,
            description: rule.description
          }
        });
        results.modsecCustom++;
      }
    }

    // 5. Import ACL Rules
    if (config.aclRules && Array.isArray(config.aclRules)) {
      await prisma.aclRule.deleteMany({});

      for (const rule of config.aclRules) {
        await prisma.aclRule.create({
          data: {
            name: rule.name,
            type: rule.type as any,
            conditionField: rule.conditionField as any,
            conditionOperator: rule.conditionOperator as any,
            conditionValue: rule.conditionValue,
            action: rule.action as any,
            enabled: rule.enabled
          }
        });
        results.acl++;
      }
    }

    // 6. Import Users (including IdP linkage for LDAP/OIDC shadow users)
    if (config.users && Array.isArray(config.users)) {
      for (const userData of config.users) {
        const authProvider = (userData.authProvider as any) || 'local';
        await prisma.user.upsert({
          where: { email: userData.email },
          update: {
            username: userData.username,
            fullName: userData.fullName,
            role: userData.role as any,
            status: (userData.status as any) || undefined,
            authProvider,
            externalId: userData.externalId ?? undefined,
            externalGroups: userData.externalGroups ?? [],
            // Update password only when master sends a hash (local users);
            // leave existing password when null (external IdP).
            ...(userData.password ? { password: userData.password } : {}),
          },
          create: {
            email: userData.email,
            username: userData.username,
            fullName: userData.fullName,
            password: userData.password, // Already hashed; may be null for external IdP
            role: userData.role as any,
            status: (userData.status as any) || 'active',
            authProvider,
            externalId: userData.externalId ?? undefined,
            externalGroups: userData.externalGroups ?? [],
            isFirstLogin: authProvider === 'local',
          }
        });
        results.users++;
      }
    }

    // 7. Import Network Load Balancers
    if (config.networkLoadBalancers && Array.isArray(config.networkLoadBalancers)) {
      for (const nlbData of config.networkLoadBalancers) {
        const nlb = await this.upsertNetworkLoadBalancerForSync(nlbData.name, {
          description: nlbData.description,
          port: nlbData.port,
          protocol: nlbData.protocol as any,
          algorithm: nlbData.algorithm as any,
          enabled: nlbData.enabled,
          proxyTimeout: nlbData.proxyTimeout,
          proxyConnectTimeout: nlbData.proxyConnectTimeout,
          proxyNextUpstream: nlbData.proxyNextUpstream,
          proxyNextUpstreamTimeout: nlbData.proxyNextUpstreamTimeout,
          proxyNextUpstreamTries: nlbData.proxyNextUpstreamTries,
          healthCheckEnabled: nlbData.healthCheckEnabled,
          healthCheckInterval: nlbData.healthCheckInterval,
          healthCheckTimeout: nlbData.healthCheckTimeout,
          healthCheckRises: nlbData.healthCheckRises,
          healthCheckFalls: nlbData.healthCheckFalls,
        });
        results.networkLoadBalancers++;

        // Import upstreams
        if (nlbData.upstreams && Array.isArray(nlbData.upstreams)) {
          await this.deleteNLBUpstreamsByNLBIdForSync(nlb.id);

          for (const upstream of nlbData.upstreams) {
            await this.createNLBUpstreamForSync({
              nlbId: nlb.id,
              host: upstream.host,
              port: upstream.port,
              weight: upstream.weight,
              maxFails: upstream.maxFails,
              failTimeout: upstream.failTimeout,
              maxConns: upstream.maxConns,
              backup: upstream.backup,
              down: upstream.down,
            });
            results.nlbUpstreams++;
          }
        }
      }
    }

    // 8. Keepalived (VRRP) — from master; does not change node mode, slave connection, or hostFlagOverrides
    if (config.keepalived) {
      const k = config.keepalived;
      const existing = await prisma.systemConfig.findFirst();
      if (existing) {
        await prisma.systemConfig.update({
          where: { id: existing.id },
          data: {
            keepalivedEnabled: k.enabled,
            keepalivedVirtualIp: k.virtualIp,
            keepalivedVrrpInterface: k.vrrpInterface,
            keepalivedRouterId: k.routerId,
            keepalivedAuthPass: k.authPass,
            keepalivedPriorityMaster: k.priorityMaster,
            keepalivedPriorityBackup: k.priorityBackup,
          },
        });
        results.keepalived = 1;
      }
    }

    // 9. Auth providers (Local / LDAP / OIDC) — upsert by type+name
    if (config.authProviders && Array.isArray(config.authProviders)) {
      for (const provider of config.authProviders) {
        await prisma.authProviderConfig.upsert({
          where: {
            type_name: {
              type: provider.type as any,
              name: provider.name,
            },
          },
          update: {
            enabled: provider.enabled,
            isSystem: provider.isSystem,
            priority: provider.priority,
            config: (provider.config as any) || {},
          },
          create: {
            type: provider.type as any,
            name: provider.name,
            enabled: provider.enabled,
            isSystem: provider.isSystem,
            priority: provider.priority,
            config: (provider.config as any) || {},
          },
        });
        results.authProviders++;
      }
    }

    // 10. Auth policies + provider links (gateway policies remapped by domain name)
    if (config.authPolicies && Array.isArray(config.authPolicies)) {
      const providerRows = await prisma.authProviderConfig.findMany();
      const providerByKey = new Map(
        providerRows.map((p) => [`${p.type}:${p.name}`, p.id])
      );

      for (const policyData of config.authPolicies) {
        let domainId: string | null = null;
        let slug = policyData.slug;

        if (policyData.target === 'access_gateway') {
          if (!policyData.domainName) continue;
          const domain = await prisma.domain.findUnique({
            where: { name: policyData.domainName },
          });
          if (!domain) continue;
          domainId = domain.id;
          // Slug embeds local domain id so it stays unique per node
          slug = `gateway:${domain.id}`;
        }

        const policy = await prisma.authPolicy.upsert({
          where: { slug },
          update: {
            name: policyData.name,
            target: policyData.target as any,
            domainId,
            enabled: policyData.enabled,
            requireMfa: policyData.requireMfa,
            groupAllow: policyData.groupAllow ?? [],
            groupDeny: policyData.groupDeny ?? [],
            sessionTtlMinutes: policyData.sessionTtlMinutes ?? null,
            description: policyData.description ?? null,
          },
          create: {
            name: policyData.name,
            slug,
            target: policyData.target as any,
            domainId,
            enabled: policyData.enabled,
            requireMfa: policyData.requireMfa,
            groupAllow: policyData.groupAllow ?? [],
            groupDeny: policyData.groupDeny ?? [],
            sessionTtlMinutes: policyData.sessionTtlMinutes ?? null,
            description: policyData.description ?? null,
          },
        });

        await prisma.authPolicyProvider.deleteMany({ where: { policyId: policy.id } });
        for (const link of policyData.providers || []) {
          const providerId = providerByKey.get(`${link.type}:${link.name}`);
          if (!providerId) continue;
          await prisma.authPolicyProvider.create({
            data: { policyId: policy.id, providerId },
          });
        }
        results.authPolicies++;
      }

      // Drop gateway policies on this node that the master no longer has
      const masterGatewayDomains = new Set(
        config.authPolicies
          .filter((p) => p.target === 'access_gateway' && p.domainName)
          .map((p) => p.domainName as string)
      );
      const slaveGatewayPolicies = await prisma.authPolicy.findMany({
        where: { target: 'access_gateway' },
      });
      for (const policy of slaveGatewayPolicies) {
        const domain = policy.domainId
          ? await prisma.domain.findUnique({ where: { id: policy.domainId } })
          : null;
        if (!domain || !masterGatewayDomains.has(domain.name)) {
          await prisma.authPolicy.delete({ where: { id: policy.id } });
        }
      }
    }

    // 11. Abuse settings (thresholds only — not live lock/circuit state)
    if (config.authAbuseSettings) {
      const s = config.authAbuseSettings;
      const existing = await prisma.authAbuseSettings.findFirst();
      const data = {
        maxFailuresPerUser: s.maxFailuresPerUser,
        userLockMinutes: s.userLockMinutes,
        maxFailuresPerIp: s.maxFailuresPerIp,
        ipBanEnabled: s.ipBanEnabled,
        ipFirewallBanAfter: s.ipFirewallBanAfter,
        maxFailuresBeforeAuthDisable: s.maxFailuresBeforeAuthDisable,
        authCircuitMinutes: s.authCircuitMinutes,
        windowMinutes: s.windowMinutes,
      };
      if (existing) {
        await prisma.authAbuseSettings.update({ where: { id: existing.id }, data });
      } else {
        await prisma.authAbuseSettings.create({ data });
      }
      results.authAbuseSettings = 1;
    }

    results.totalChanges =
      results.domains +
      results.ssl +
      results.modsecCRS +
      results.modsecCustom +
      results.acl +
      results.users +
      results.networkLoadBalancers +
      results.keepalived +
      results.authProviders +
      results.authPolicies +
      results.authAbuseSettings;

    return results;
  }

  /**
   * Get all Network Load Balancers for sync
   */
  async getAllNetworkLoadBalancersForSync() {
    return prisma.networkLoadBalancer.findMany({
      include: {
        upstreams: true,
      },
    });
  }

  /**
   * Upsert Network Load Balancer for sync
   */
  async upsertNetworkLoadBalancerForSync(name: string, data: any) {
    return prisma.networkLoadBalancer.upsert({
      where: { name },
      update: data,
      create: { name, ...data },
    });
  }

  /**
   * Create NLB upstream for sync
   */
  async createNLBUpstreamForSync(data: any) {
    return prisma.nLBUpstream.create({
      data,
    });
  }

  /**
   * Delete NLB upstreams by NLB ID for sync
   */
  async deleteNLBUpstreamsByNLBIdForSync(nlbId: string) {
    return prisma.nLBUpstream.deleteMany({
      where: { nlbId },
    });
  }

  /**
   * Update system config last connected timestamp
   */
  async updateSystemConfigLastConnected(): Promise<void> {
    const systemConfig = await prisma.systemConfig.findFirst();
    if (systemConfig) {
      await prisma.systemConfig.update({
        where: { id: systemConfig.id },
        data: {
          lastConnectedAt: new Date()
        }
      });
    }
  }
}
