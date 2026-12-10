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

const router = Router();

// All routes require authentication
router.use(authenticate);

// System configuration routes
router.get('/', getSystemConfig);
router.get('/host-flags', authorize('admin'), getHostFlags);
router.put('/host-flags', authorize('admin'), updateHostFlags);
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
