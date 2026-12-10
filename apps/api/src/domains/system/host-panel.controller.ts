import { Response } from 'express';
import { AuthRequest } from '../../middleware/auth';
import logger from '../../utils/logger';
import { ResponseUtil } from '../../shared/utils/response.util';
import { ValidationError } from '../../shared/errors/app-error';
import {
  changeHold,
  changeInterface,
  changePackage,
  changePower,
  changeRoute,
  changeService,
  cleanAptCache,
  growPartition,
  readApt,
  readDisks,
  readFullUpgradeLog,
  readNetwork,
  readOverview,
  readServices,
  refreshAptLists,
  runFullUpgrade,
} from './host-panel.service';

function fail(res: Response, error: unknown, fallback: string): void {
  if (error instanceof ValidationError) {
    ResponseUtil.error(res, error.message, 400);
    return;
  }
  const message = error instanceof Error ? error.message : fallback;
  ResponseUtil.error(res, message, 500);
}

export const getHostOverview = async (_req: AuthRequest, res: Response): Promise<void> => {
  try {
    ResponseUtil.success(res, readOverview());
  } catch (error: unknown) {
    logger.error('Host overview error:', error);
    fail(res, error, 'Failed to read host overview');
  }
};

export const getHostApt = async (_req: AuthRequest, res: Response): Promise<void> => {
  try {
    ResponseUtil.success(res, await readApt());
  } catch (error: unknown) {
    logger.error('Host apt read error:', error);
    fail(res, error, 'Failed to read package status');
  }
};

export const postHostAptUpdate = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const result = await refreshAptLists();
    logger.info('Host apt update', { userId: req.user?.userId, command: result.command, executed: result.executed });
    ResponseUtil.success(res, result, result.executed ? 'Package lists refreshed' : 'Package list refresh planned');
  } catch (error: unknown) {
    logger.error('Host apt update error:', error);
    fail(res, error, 'Failed to refresh package lists');
  }
};

export const postHostCacheClean = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const result = await cleanAptCache();
    logger.info('Host apt clean', { userId: req.user?.userId, command: result.command, executed: result.executed });
    ResponseUtil.success(res, result, 'Apt cache cleaned');
  } catch (error: unknown) {
    logger.error('Host apt clean error:', error);
    fail(res, error, 'Failed to clean apt cache');
  }
};

export const postHostPackage = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const result = await changePackage(req.body?.action, req.body?.name);
    logger.info('Host package change', { userId: req.user?.userId, command: result.command, executed: result.executed });
    ResponseUtil.success(res, result, result.executed ? 'Package command finished' : 'Package command planned');
  } catch (error: unknown) {
    logger.error('Host package change error:', error);
    fail(res, error, 'Package command failed');
  }
};

export const postHostHold = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const result = await changeHold(req.body?.action, req.body?.name);
    logger.info('Host package hold', { userId: req.user?.userId, command: result.command, executed: result.executed });
    ResponseUtil.success(res, result, result.executed ? 'Hold command finished' : 'Hold command planned');
  } catch (error: unknown) {
    logger.error('Host package hold error:', error);
    fail(res, error, 'Hold command failed');
  }
};

export const postHostFullUpgrade = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const result = await runFullUpgrade();
    logger.info('Host full upgrade', { userId: req.user?.userId, command: result.command, executed: result.executed, scheduled: result.scheduled, runId: result.runId });
    const message = result.scheduled ? 'Full upgrade scheduled' : result.executed ? 'Full upgrade finished' : 'Full upgrade planned';
    ResponseUtil.success(res, result, message);
  } catch (error: unknown) {
    logger.error('Host full upgrade error:', error);
    fail(res, error, 'Full upgrade failed');
  }
};

export const getHostFullUpgradeLog = async (_req: AuthRequest, res: Response): Promise<void> => {
  try {
    ResponseUtil.success(res, await readFullUpgradeLog());
  } catch (error: unknown) {
    logger.error('Host full upgrade log error:', error);
    fail(res, error, 'Failed to read full upgrade log');
  }
};

export const getHostNetwork = async (_req: AuthRequest, res: Response): Promise<void> => {
  try {
    ResponseUtil.success(res, await readNetwork());
  } catch (error: unknown) {
    logger.error('Host network read error:', error);
    fail(res, error, 'Failed to read network');
  }
};

export const postHostInterface = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const result = await changeInterface(req.body?.action, req.body?.name, req.body?.cidr);
    logger.info('Host address change', { userId: req.user?.userId, command: result.command, executed: result.executed });
    ResponseUtil.success(res, result, result.executed ? 'Address command finished' : 'Address command planned');
  } catch (error: unknown) {
    logger.error('Host address change error:', error);
    fail(res, error, 'Address command failed');
  }
};

export const postHostRoute = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const result = await changeRoute(req.body?.action, req.body?.destination, req.body?.via, req.body?.dev);
    logger.info('Host route change', { userId: req.user?.userId, command: result.command, executed: result.executed });
    ResponseUtil.success(res, result, result.executed ? 'Route command finished' : 'Route command planned');
  } catch (error: unknown) {
    logger.error('Host route change error:', error);
    fail(res, error, 'Route command failed');
  }
};

export const getHostDisks = async (_req: AuthRequest, res: Response): Promise<void> => {
  try {
    ResponseUtil.success(res, await readDisks());
  } catch (error: unknown) {
    logger.error('Host disk read error:', error);
    fail(res, error, 'Failed to read disks');
  }
};

export const postHostPartition = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const result = await growPartition(req.body?.disk, req.body?.partition, req.body?.action);
    logger.info('Host partition grow', { userId: req.user?.userId, command: result.command, executed: result.executed });
    ResponseUtil.success(res, result, result.executed ? 'Partition grow finished' : 'Partition grow planned');
  } catch (error: unknown) {
    logger.error('Host partition grow error:', error);
    fail(res, error, 'Partition grow failed');
  }
};

export const getHostServices = async (_req: AuthRequest, res: Response): Promise<void> => {
  try {
    ResponseUtil.success(res, await readServices());
  } catch (error: unknown) {
    logger.error('Host service read error:', error);
    fail(res, error, 'Failed to read services');
  }
};

export const postHostService = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const result = await changeService(req.body?.action, req.body?.unit);
    logger.info('Host service change', { userId: req.user?.userId, command: result.command, executed: result.executed });
    ResponseUtil.success(res, result, result.executed ? 'Service command finished' : 'Service command planned');
  } catch (error: unknown) {
    logger.error('Host service change error:', error);
    fail(res, error, 'Service command failed');
  }
};

export const postHostPower = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const result = await changePower(req.body?.action);
    logger.info('Host power command', { userId: req.user?.userId, command: result.command, executed: result.executed });
    ResponseUtil.success(res, result, result.executed ? 'Power command finished' : 'Power command planned');
  } catch (error: unknown) {
    logger.error('Host power command error:', error);
    fail(res, error, 'Power command failed');
  }
};
