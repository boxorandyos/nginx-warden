import express, { Application } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import cookieParser from 'cookie-parser';
import { config } from './config';
import routes from './routes';
import { errorHandler, notFound } from './middleware/errorHandler';
import logger from './utils/logger';
import { getMergedCorsOrigins, loadPortalCorsFromDatabase } from './domains/system/portal-access-sync.service';
import { initializeNginxForSSL } from './utils/nginx-setup';
import { modSecSetupService } from './domains/modsec/services/modsec-setup.service';
import { startAlertMonitoring, stopAlertMonitoring } from './domains/alerts/services/alert-monitoring.service';
import { startSlaveNodeStatusCheck, stopSlaveNodeStatusCheck } from './domains/cluster/services/slave-status-checker.service';
import { backupSchedulerService } from './domains/backup/services/backup-scheduler.service';
import { sslSchedulerService } from './domains/ssl/services/ssl-scheduler.service';
import { slaveSyncSchedulerService } from './domains/cluster/services/slave-sync-scheduler.service';
import { nginxSslHealService } from './domains/ssl/services/nginx-ssl-heal.service';
import { ensureIdentityDefaults } from './domains/identity/services/policy.service';
import { loadHostFlagOverridesAtStartup } from './domains/system/host-flag-runtime';
import { retryWithBackoff } from './utils/retry';

const app: Application = express();
let server: ReturnType<Application['listen']> | null = null;
let monitoringTimer: NodeJS.Timeout | null = null;
let slaveStatusTimer: NodeJS.Timeout | null = null;
let backupSchedulerTimer: NodeJS.Timeout | null = null;
let sslSchedulerTimer: NodeJS.Timeout | null = null;

// Security middleware
// app.use(helmet());

// CORS — env origins plus portal access URLs from database (see Configuration page)
// Denied origins still get OPTIONS 204 from the cors package, but without
// Access-Control-Allow-Origin → browser reports Axios "Network Error" / blank status.
app.use(cors({
  origin: (requestOrigin, callback) => {
    const allowList = getMergedCorsOrigins();
    if (!requestOrigin) {
      callback(null, true);
      return;
    }
    // Browsers never send a trailing slash; normalize both sides for safety
    const origin = requestOrigin.replace(/\/$/, '');
    if (allowList.includes(origin) || allowList.includes(requestOrigin)) {
      callback(null, requestOrigin);
      return;
    }
    logger.warn(
      `CORS denied Origin=${requestOrigin} (allow list: ${allowList.join(', ') || '(empty)'})`
    );
    callback(null, false);
  },
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'Cookie'],
  credentials: true,
}));
// Body parser
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());

// Logging
if (config.nodeEnv === 'development') {
  app.use(morgan('dev'));
} else {
  app.use(morgan('combined'));
}

app.get('/metrics', async (_req, res) => {
  try {
    const { platformStore } = await import('./domains/platform/prisma-store');
    const { prometheusText } = await import('./domains/platform/platform');
    res.type('text/plain; version=0.0.4').send(prometheusText(await platformStore.metrics()));
  } catch {
    res.type('text/plain; version=0.0.4').send('# TYPE warden_up gauge\nwarden_up 1\n');
  }
});

// Routes
app.use('/api', routes);

// Error handling
app.use(notFound);
app.use(errorHandler);

const PORT = config.port;

// Initialize nginx configuration for SSL/ACME
initializeNginxForSSL().catch((error) => {
  logger.warn(`Failed to initialize nginx for SSL: ${error.message}`);
  logger.warn('SSL features may not work properly. Please ensure nginx is installed and you have proper permissions.');
});

// Initialize ModSecurity configuration for CRS management
modSecSetupService.initializeModSecurityConfig().catch((error) => {
  logger.warn(`Failed to initialize ModSecurity config: ${error.message}`);
  logger.warn('CRS rule management features may not work properly.');
});

async function startServer(): Promise<void> {
  // Postgres runs in Docker (nginx-warden-postgres), which is not ordered by
  // postgresql.service. Retry instead of exiting on the first refused connection.
  await retryWithBackoff(() => loadPortalCorsFromDatabase(), {
    attempts: 12,
    initialDelayMs: 1000,
    maxDelayMs: 10_000,
    onRetry: (error, attempt, delayMs) => {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn(
        `Database not ready (attempt ${attempt}/12, retry in ${delayMs}ms). ${message}`
      );
    },
  });

  try {
    await loadHostFlagOverridesAtStartup();
  } catch (error) {
    logger.error('Host flag overrides were not applied (continuing startup):', error);
  }

  try {
    await ensureIdentityDefaults();
    logger.info('🔐 Identity defaults ensured (Local IdP + admin portal policy)');
  } catch (error) {
    logger.error('Identity bootstrap failed (continuing startup):', error);
  }

  // Repair site configs that still reference deleted SSL files before accepting traffic /
  // before update.sh runs nginx -t against sites-enabled. Cap wait so a hung nginx
  // cannot leave the API unbound (UI up, XHR Network Error on :3001).
  const HEAL_TIMEOUT_MS = 45_000;
  try {
    const heal = await Promise.race([
      nginxSslHealService.repair(),
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new Error(`SSL/nginx heal timed out after ${HEAL_TIMEOUT_MS}ms`)),
          HEAL_TIMEOUT_MS
        )
      ),
    ]);
    logger.info(
      `🩺 SSL/nginx heal: disabledSsl=${heal.disabledSsl}, certs=${heal.certsWritten}, domains=${heal.domainsRegenerated}, sitesDisabledMissingCert=${heal.sitesDisabledMissingCert}, reloadOk=${heal.reloadOk}`
    );
  } catch (error) {
    logger.error('SSL/nginx heal failed (continuing startup):', error);
  }

  server = app.listen(PORT, config.host, async () => {
    logger.info(
      `🚀 Server listening on http://${config.host}:${PORT} (${config.nodeEnv})`
    );
    logger.info(`📡 CORS allow list: ${getMergedCorsOrigins().join(', ')}`);
  
  // Start alert monitoring service (global scan every 10 seconds)
  // Each rule has its own checkInterval for when to actually check
  monitoringTimer = startAlertMonitoring(10);
  
  // Start slave node status checker (check every minute)
  slaveStatusTimer = startSlaveNodeStatusCheck();
  
  // Initialize and start backup scheduler (check every minute)
  try {
    await backupSchedulerService.initializeSchedules();
    backupSchedulerTimer = backupSchedulerService.start(60000);
    logger.info('📦 Backup scheduler initialized and started');
  } catch (error) {
    logger.error('Failed to start backup scheduler:', error);
  }
  
  // Start SSL auto-renew scheduler (check every hour, renew if expires in 30 days)
  try {
    sslSchedulerTimer = sslSchedulerService.start(3600000, 30);
    logger.info('🔒 SSL auto-renew scheduler started');
  } catch (error) {
    logger.error('Failed to start SSL auto-renew scheduler:', error);
  }

  try {
    await slaveSyncSchedulerService.start();
  } catch (error) {
    logger.error('Failed to start slave sync scheduler:', error);
  }
  });
}

startServer().catch((err) => {
  logger.error('Failed to start server:', err);
  process.exit(1);
});

// Graceful shutdown
process.on('SIGTERM', () => {
  logger.info('SIGTERM signal received: closing HTTP server');
  if (monitoringTimer) {
    stopAlertMonitoring(monitoringTimer);
  }
  if (slaveStatusTimer) {
    stopSlaveNodeStatusCheck(slaveStatusTimer);
  }
  if (backupSchedulerTimer) {
    backupSchedulerService.stop(backupSchedulerTimer);
  }
  if (sslSchedulerTimer) {
    sslSchedulerService.stop(sslSchedulerTimer);
  }
  slaveSyncSchedulerService.stop();
  server?.close(() => {
    logger.info('HTTP server closed');
    process.exit(0);
  });
});

process.on('SIGINT', () => {
  logger.info('SIGINT signal received: closing HTTP server');
  if (monitoringTimer) {
    stopAlertMonitoring(monitoringTimer);
  }
  if (slaveStatusTimer) {
    stopSlaveNodeStatusCheck(slaveStatusTimer);
  }
  if (backupSchedulerTimer) {
    backupSchedulerService.stop(backupSchedulerTimer);
  }
  if (sslSchedulerTimer) {
    sslSchedulerService.stop(sslSchedulerTimer);
  }
  slaveSyncSchedulerService.stop();
  server?.close(() => {
    logger.info('HTTP server closed');
    process.exit(0);
  });
});

export default app;
