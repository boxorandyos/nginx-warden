import { Response } from 'express';
import { AuthRequest } from '../../middleware/auth';
import logger from '../../utils/logger';
import { SystemConfigService } from './system-config.service';
import { listHostNetworkInterfaceNames } from './network-interfaces.service';
import { parseMaintenanceKind } from './maintenance';
import { triggerSlaveUpgrades } from './slave-upgrade.service';
import { readSystemUpdateLogTail, runGithubUpdateAndInstallScript, runNodeReloadScript, runPackageUpdateScript } from './system-update.service';
import { listRuntimes, scheduleRuntimeUpgrade } from './runtime.service';
import { ResponseUtil } from '../../shared/utils/response.util';
import { ValidationError, NotFoundError } from '../../shared/errors/app-error';

const systemConfigService = new SystemConfigService();

/**
 * Host environment flags for this server (admin only). Not synced to slaves.
 */
export const getHostFlags = async (_req: AuthRequest, res: Response): Promise<void> => {
  try {
    const view = await systemConfigService.getHostFlags();
    ResponseUtil.success(res, view);
  } catch (error: unknown) {
    logger.error('Get host flags error:', error);
    ResponseUtil.error(res, 'Failed to read host flags', 500);
  }
};

export const updateHostFlags = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const view = await systemConfigService.updateHostFlags(
      (req.body as { overrides?: unknown } | undefined)?.overrides,
    );
    logger.info('Host flags updated', {
      userId: req.user?.userId,
      keys: Object.keys(view.overrides),
    });
    ResponseUtil.success(res, view, 'Host flags updated');
  } catch (error: unknown) {
    logger.error('Update host flags error:', error);
    if (error instanceof ValidationError) {
      ResponseUtil.error(res, error.message, 400);
      return;
    }
    ResponseUtil.error(res, 'Failed to update host flags', 500);
  }
};

/**
 * Update allowed portal origins (admin only) — drives API CORS and Vite allowedHosts file.
 */
export const updatePortalAccessOrigins = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { portalAccessOrigins } = req.body as { portalAccessOrigins?: unknown };
    const config = await systemConfigService.updatePortalAccessOrigins(portalAccessOrigins);

    logger.info('Portal access origins updated', {
      userId: req.user?.userId,
      count: config.portalAccessOrigins?.length ?? 0,
    });

    ResponseUtil.success(res, config, 'Portal access configuration updated');
  } catch (error: unknown) {
    logger.error('Update portal access origins error:', error);

    if (error instanceof ValidationError) {
      ResponseUtil.error(res, error.message, 400);
      return;
    }

    ResponseUtil.error(res, 'Failed to update portal access configuration', 500);
  }
};

/**
 * Restart frontend systemd unit (admin only).
 */
export const restartFrontend = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    await systemConfigService.restartFrontendService();
    logger.info('Frontend service restarted via API', { userId: req.user?.userId });
    ResponseUtil.success(res, { ok: true }, 'Frontend service restarted');
  } catch (error: unknown) {
    logger.error('Restart frontend error:', error);
    const message =
      error instanceof Error ? error.message : 'Failed to restart frontend service';
    ResponseUtil.error(res, message, 500);
  }
};

/**
 * Pull latest from git (origin + branch) and run scripts/update.sh — admin only, long-running.
 */
export const runSystemUpdate = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const result = await runGithubUpdateAndInstallScript();
    logger.info('System update from UI', {
      userId: req.user?.userId,
      scheduled: result.scheduled,
      logFile: result.logFile,
    });
    ResponseUtil.success(
      res,
      result,
      result.scheduled ? 'System update scheduled' : 'System update was not run; it is only planned',
    );
  } catch (error: unknown) {
    logger.error('System update error:', error);
    const message = error instanceof Error ? error.message : 'System update failed';
    ResponseUtil.error(res, message, 500);
  }
};

/** Node and Postgres majors. Admin only. Does not run unless host updates are enabled. */
export const getRuntimes = async (_req: AuthRequest, res: Response): Promise<void> => {
  try {
    ResponseUtil.success(res, await listRuntimes(), 'Runtimes');
  } catch (error: unknown) {
    logger.error('List runtimes error:', error);
    ResponseUtil.error(res, 'Failed to read runtimes', 500);
  }
};

/** Rebuild and restart on the Node binary on disk. No git pull. Admin only. */
export const runNodeReload = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const result = await runNodeReloadScript();
    logger.info('Node reload from UI', {
      userId: req.user?.userId,
      scheduled: result.scheduled,
      logFile: result.logFile,
    });
    const message = result.scheduled
      ? 'Node reload scheduled'
      : result.reloadSkip === 'unsupported'
        ? 'Node reload was not run; the Node major on disk is not one this API can run'
        : result.reloadSkip === 'current'
          ? 'Node reload was not run; the API process already matches the Node major on disk'
          : result.reloadSkip === 'unreadable'
            ? 'Node reload was not run; the Node binary on disk could not be read'
            : 'Node reload was not run; it is only planned';
    ResponseUtil.success(res, result, message);
  } catch (error: unknown) {
    logger.error('Node reload error:', error);
    const message = error instanceof Error ? error.message : 'Node reload failed';
    ResponseUtil.error(res, message, 500);
  }
};

export const runRuntimeUpgrade = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const result = await scheduleRuntimeUpgrade(String(req.body?.component ?? ''));
    logger.info('Runtime upgrade from UI', {
      userId: req.user?.userId,
      component: result.component,
      executed: result.executed,
      databaseUrlUpdated: result.databaseUrlUpdated,
      apiRestarted: result.apiRestarted,
    });
    const message = result.databaseUrlUpdated
      ? 'API pointed at the Postgres copy'
      : result.executed
        ? 'Runtime upgrade scheduled'
        : 'Runtime upgrade planned';
    ResponseUtil.success(res, result, message);
  } catch (error: unknown) {
    logger.error('Runtime upgrade error:', error);
    const message = error instanceof Error ? error.message : 'Runtime upgrade failed';
    ResponseUtil.error(res, message, 400);
  }
};

/** Upgrade the fixed host package allowlist. Admin only. */
export const runPackageUpdate = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const result = await runPackageUpdateScript();
    logger.info('Package update from UI', { userId: req.user?.userId, scheduled: result.scheduled });
    ResponseUtil.success(res, result, 'Package update scheduled');
  } catch (error: unknown) {
    logger.error('Package update error:', error);
    const message = error instanceof Error ? error.message : 'Package update failed';
    ResponseUtil.error(res, message, 500);
  }
};

export const upgradeSlaves = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const kind = parseMaintenanceKind(req.body?.kind ?? 'product');
    const nodeId = req.body?.nodeId ? String(req.body.nodeId) : undefined;
    const results = await triggerSlaveUpgrades(kind, nodeId);
    logger.info('Slave upgrades triggered', { userId: req.user?.userId, kind, count: results.length });
    ResponseUtil.success(res, { kind, results }, 'Slave upgrades requested');
  } catch (error: unknown) {
    logger.error('Slave upgrade error:', error);
    const message = error instanceof Error ? error.message : 'Slave upgrade failed';
    const status = message.includes('kind must') || message.includes('not found') || message.includes('Only the master') ? 400 : 500;
    ResponseUtil.error(res, message, status);
  }
};

/**
 * Tail of the server update log (admin only) — for UI polling without long-running POST.
 */
export const getSystemUpdateLog = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const payload = await readSystemUpdateLogTail();
    ResponseUtil.success(res, payload);
  } catch (error: unknown) {
    logger.error('Read system update log error:', error);
    const message = error instanceof Error ? error.message : 'Failed to read update log';
    ResponseUtil.error(res, message, 500);
  }
};

/**
 * List host network interface names (for Keepalived / VRRP) — admin only.
 */
export const getNetworkInterfaces = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const interfaces = await listHostNetworkInterfaceNames();
    ResponseUtil.success(res, { interfaces });
  } catch (error: unknown) {
    logger.error('Get network interfaces error:', error);
    ResponseUtil.error(res, 'Failed to list network interfaces', 500);
  }
};

/**
 * VRRP / Keepalived HA (virtual IP) — admin only, master node mode only.
 */
export const updateKeepalived = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const config = await systemConfigService.updateKeepalivedSettings(req.body);
    logger.info('Keepalived settings updated', { userId: req.user?.userId });
    ResponseUtil.success(res, config, 'Keepalived settings updated');
  } catch (error: unknown) {
    logger.error('Update keepalived error:', error);
    if (error instanceof ValidationError) {
      ResponseUtil.error(res, error.message, 400);
      return;
    }
    ResponseUtil.error(res, 'Failed to update Keepalived settings', 500);
  }
};

/**
 * ACME defaults (Let's Encrypt / ZeroSSL) and ZeroSSL EAB credentials.
 */
export const updateAcmeSettings = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const config = await systemConfigService.updateAcmeSettings(req.body);
    logger.info('ACME settings updated', { userId: req.user?.userId });
    ResponseUtil.success(res, config, 'ACME settings updated');
  } catch (error: unknown) {
    logger.error('Update ACME settings error:', error);
    if (error instanceof ValidationError) {
      ResponseUtil.error(res, error.message, 400);
      return;
    }
    ResponseUtil.error(res, 'Failed to update ACME settings', 500);
  }
};

/**
 * Get system configuration
 */
export const getSystemConfig = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const config = await systemConfigService.getSystemConfig();
    ResponseUtil.success(res, config);
  } catch (error) {
    logger.error('Get system config error:', error);
    ResponseUtil.error(res, 'Failed to get system configuration', 500);
  }
};

/**
 * Update node mode
 */
export const updateNodeMode = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { nodeMode } = req.body;

    const config = await systemConfigService.updateNodeMode(nodeMode);

    logger.info(`Node mode changed to: ${nodeMode}`, {
      userId: req.user?.userId,
      configId: config.id,
    });

    try {
      const { slaveSyncSchedulerService } = await import(
        '../cluster/services/slave-sync-scheduler.service'
      );
      await slaveSyncSchedulerService.restart();
    } catch (e) {
      logger.warn('Failed to refresh slave sync scheduler after mode change', e);
    }

    ResponseUtil.success(res, config, `Node mode changed to ${nodeMode}`);
  } catch (error: any) {
    logger.error('Update node mode error:', error);

    if (error instanceof ValidationError) {
      ResponseUtil.error(res, error.message, 400);
      return;
    }

    ResponseUtil.error(res, 'Failed to update node mode', 500);
  }
};

/**
 * Connect to master node
 */
export const connectToMaster = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { masterHost, masterPort, masterApiKey, syncInterval } = req.body;

    const config = await systemConfigService.connectToMaster(
      masterHost,
      masterPort,
      masterApiKey,
      syncInterval
    );

    logger.info('Successfully connected to master', {
      userId: req.user?.userId,
      masterHost,
      masterPort,
    });

    ResponseUtil.success(res, config, 'Successfully connected to master node');
  } catch (error: any) {
    logger.error('Connect to master error:', error);

    if (error instanceof ValidationError || error instanceof NotFoundError) {
      // If it's a connection error, still return the config with error details
      if (error.message.includes('Failed to connect')) {
        try {
          const config = await systemConfigService.getSystemConfig();
          res.status(400).json({
            success: false,
            message: error.message,
            data: config,
          });
          return;
        } catch {
          // If can't get config, just return error
        }
      }
      ResponseUtil.error(res, error.message, 400);
      return;
    }

    ResponseUtil.error(res, error.message || 'Failed to connect to master', 500);
  }
};

/**
 * Disconnect from master node
 */
export const disconnectFromMaster = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const config = await systemConfigService.disconnectFromMaster();

    logger.info('Disconnected from master', {
      userId: req.user?.userId,
    });

    ResponseUtil.success(res, config, 'Disconnected from master node');
  } catch (error: any) {
    logger.error('Disconnect from master error:', error);

    if (error instanceof NotFoundError) {
      ResponseUtil.error(res, error.message, 400);
      return;
    }

    ResponseUtil.error(res, 'Failed to disconnect from master', 500);
  }
};

/**
 * Test connection to master
 */
export const testMasterConnection = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const result = await systemConfigService.testMasterConnection();

    res.json({
      success: true,
      message: 'Connection to master successful',
      data: result,
    });
  } catch (error: any) {
    logger.error('Test master connection error:', error);

    if (error instanceof ValidationError || error instanceof NotFoundError) {
      ResponseUtil.error(res, error.message, 400);
      return;
    }

    ResponseUtil.error(
      res,
      error.response?.data?.message || error.message || 'Connection test failed',
      400
    );
  }
};

/**
 * Sync configuration from master
 */
export const syncWithMaster = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    // Extract JWT token from request
    const authHeader = req.headers.authorization;
    const token = authHeader ? authHeader.substring(7) : ''; // Remove 'Bearer '

    const result = await systemConfigService.syncWithMaster(token);

    res.json({
      success: true,
      message: result.imported
        ? 'Configuration synchronized successfully'
        : 'Configuration already synchronized (no changes detected)',
      data: result,
    });
  } catch (error: any) {
    logger.error('Sync with master error:', error);

    if (error instanceof ValidationError || error instanceof NotFoundError) {
      ResponseUtil.error(
        res,
        error.message,
        400
      );
      return;
    }

    ResponseUtil.error(
      res,
      error.response?.data?.message || error.message || 'Sync failed',
      500
    );
  }
};
