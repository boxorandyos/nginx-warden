-- Per-host environment flag overrides. Slave sync does not read or write this column.
ALTER TABLE "system_configs" ADD COLUMN "hostFlagOverrides" JSONB NOT NULL DEFAULT '{}';
