import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  hostFlag,
  toHostFlagForm,
  unwrapHostFlags,
} from '../../../../../web/src/components/maintenance/host-flags-view';

const maintenanceDir = path.resolve(__dirname, '../../../../../web/src/components/maintenance');

describe('Maintenance host flags when effective is missing', () => {
  it('does not throw reading ENABLE_WEB_SYSTEM_UPDATE', () => {
    const missing = { boot: {}, overrides: {}, containerized: false };
    expect(() => toHostFlagForm(missing)).not.toThrow();
    expect(toHostFlagForm(missing).productUpdate).toBe(false);
    expect(hostFlag(unwrapHostFlags(missing), 'effective', 'ENABLE_WEB_SYSTEM_UPDATE')).toBeUndefined();

    const envelope = {
      success: true,
      message: 'ok',
      data: {
        effective: { ENABLE_WEB_SYSTEM_UPDATE: '1' },
        boot: { ENABLE_WEB_SYSTEM_UPDATE: null },
        overrides: {},
        containerized: false,
      },
    };
    expect(toHostFlagForm(envelope).productUpdate).toBe(true);
    expect(toHostFlagForm(envelope).hostCommands).toBe('follow');
  });

  it('fails if Maintenance reads ENABLE_WEB_SYSTEM_UPDATE without a guard', () => {
    const card = readFileSync(path.join(maintenanceDir, 'HostFlagsCard.tsx'), 'utf8');
    const helper = readFileSync(path.join(maintenanceDir, 'host-flags-view.ts'), 'utf8');
    const unguarded = /\.effective\.ENABLE_WEB_SYSTEM_UPDATE/;
    expect(card).not.toMatch(unguarded);
    expect(helper).not.toMatch(unguarded);
    expect(helper).toContain("hostFlag(view, 'effective', 'ENABLE_WEB_SYSTEM_UPDATE')");
    expect(card).toContain('toHostFlagForm');
  });
});
