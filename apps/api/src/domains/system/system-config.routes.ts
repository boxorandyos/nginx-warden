import { Router } from 'express';
import { authenticate, authorize } from '../../middleware/auth';
import {
  getSystemConfig,
  getHostFlags,
  updateHostFlags,
  updateNodeMode,
  updatePortalAccessOrigins,
  updateKeepalived,
  updateAcmeSettings,
  getNetworkInterfaces,
  restartFrontend,
  runSystemUpdate,
  runPackageUpdate,
  getRuntimes,
  runRuntimeUpgrade,
  runNodeReload,
  upgradeSlaves,
  getSystemUpdateLog,
  connectToMaster,
  disconnectFromMaster,
  testMasterConnection,
  syncWithMaster,
} from './system-config.controller';
import {
  getHostOverview,
  getHostApt,
  postHostAptUpdate,
  postHostCacheClean,
  postHostPackage,
  postHostHold,
  postHostFullUpgrade,
  getHostFullUpgradeLog,
  getHostNetwork,
  postHostInterface,
  postHostRoute,
  getHostDisks,
  postHostPartition,
  getHostServices,
  postHostService,
  postHostPower,
} from './host-panel.controller';

const router = Router();

// All routes require authentication
router.use(authenticate);

// System configuration routes
router.get('/', getSystemConfig);
router.get('/host-flags', authorize('admin'), getHostFlags);
router.put('/host-flags', authorize('admin'), updateHostFlags);
router.get('/host/overview', authorize('admin'), getHostOverview);
router.get('/host/apt', authorize('admin'), getHostApt);
router.post('/host/apt-update', authorize('admin'), postHostAptUpdate);
router.post('/host/cache-clean', authorize('admin'), postHostCacheClean);
router.post('/host/package', authorize('admin'), postHostPackage);
router.post('/host/hold', authorize('admin'), postHostHold);
router.post('/host/full-upgrade', authorize('admin'), postHostFullUpgrade);
router.get('/host/full-upgrade-log', authorize('admin'), getHostFullUpgradeLog);
router.get('/host/network', authorize('admin'), getHostNetwork);
router.post('/host/interface', authorize('admin'), postHostInterface);
router.post('/host/route', authorize('admin'), postHostRoute);
router.get('/host/disks', authorize('admin'), getHostDisks);
router.post('/host/partition', authorize('admin'), postHostPartition);
router.get('/host/services', authorize('admin'), getHostServices);
router.post('/host/service', authorize('admin'), postHostService);
router.post('/host/power', authorize('admin'), postHostPower);
router.put('/node-mode', updateNodeMode);
router.put('/portal-access', authorize('admin'), updatePortalAccessOrigins);
router.put('/keepalived', authorize('admin'), updateKeepalived);
router.put('/acme', authorize('admin'), updateAcmeSettings);
router.get('/network-interfaces', authorize('admin'), getNetworkInterfaces);
router.post('/restart-frontend', authorize('admin'), restartFrontend);
router.post('/system-update', authorize('admin'), runSystemUpdate);
router.post('/package-update', authorize('admin'), runPackageUpdate);
router.get('/runtimes', authorize('admin'), getRuntimes);
router.post('/runtime-upgrade', authorize('admin'), runRuntimeUpgrade);
router.post('/node-reload', authorize('admin'), runNodeReload);
router.post('/upgrade-slaves', authorize('admin'), upgradeSlaves);
router.get('/system-update-log', authorize('admin'), getSystemUpdateLog);

// Slave mode routes
router.post('/connect-master', connectToMaster);
router.post('/disconnect-master', disconnectFromMaster);
router.post('/test-master-connection', testMasterConnection);
router.post('/sync', syncWithMaster);

export default router;
