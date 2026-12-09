import prisma from '../../config/database';
import logger from '../../utils/logger';
import { applyProcessHostFlagOverrides, coerceStoredOverrides } from './host-flags';

/** Read this server's overrides and apply them to the API process. */
export async function loadHostFlagOverridesAtStartup(): Promise<void> {
  const row = await prisma.systemConfig.findFirst({
    select: { hostFlagOverrides: true },
  });
  const overrides = coerceStoredOverrides(row?.hostFlagOverrides);
  applyProcessHostFlagOverrides(overrides);
  logger.info('Host flag overrides applied', { keys: Object.keys(overrides) });
}
