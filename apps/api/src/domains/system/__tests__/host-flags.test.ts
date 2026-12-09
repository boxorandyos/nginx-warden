import { beforeEach, describe, expect, it } from 'vitest';
import { hostUpdateAllowed, webSystemUpdateEnabled } from '../maintenance';
import {
  HOST_FLAG_KEYS,
  applyHostFlagOverrides,
  applyProcessHostFlagOverrides,
  canonicalHostFlagValue,
  coerceStoredOverrides,
  describeHostFlags,
  explicitHostFlagOverrides,
  isGitBranchName,
  isHostFlagKey,
  parseHostFlagOverrides,
  resetHostFlagBootForTests,
  type HostFlagEnv,
} from '../host-flags';

const DENIED = [
  'NODE_ENV',
  'PORT',
  'HOST',
  'DATABASE_URL',
  'JWT_ACCESS_SECRET',
  'JWT_REFRESH_SECRET',
  'SESSION_SECRET',
  'SMTP_PASS',
  'SMTP_HOST',
  'SMTP_PORT',
  'SSL_DIR',
  'ACME_DIR',
  'NGINX_WARDEN_ROOT',
  'CONTAINERIZED',
  'VITE_API_URL',
  'VITE_API_USE_FIXED',
  'CORS_ORIGIN',
  'CROWDSEC_API_KEY',
  'WARDEN_API_PORT',
  'KEEPALIVED_CONF_PATH',
];

describe('host flag allowlist', () => {
  it('lists only flags that have no screen of their own', () => {
    expect([...HOST_FLAG_KEYS]).toEqual([
      'ENABLE_WEB_SYSTEM_UPDATE',
      'WARDEN_ALLOW_HOST_UPDATE',
      'UPDATE_GIT_REMOTE',
      'UPDATE_GIT_BRANCH',
      'UPDATE_GIT_NO_STASH',
      'NFT_APPLY_DISABLED',
      'ENABLE_CROWDSEC_NGINX_LUA',
      'UPSTREAM_HEALTH_ON_SAVE',
      'SMTP_SECURE',
    ]);
    for (const key of DENIED) {
      expect(isHostFlagKey(key)).toBe(false);
      expect(() => parseHostFlagOverrides({ [key]: '1' })).toThrow(/Unknown host flag/);
    }
  });

  it('accepts the three host-command modes and canonical loose booleans', () => {
    expect(parseHostFlagOverrides({ WARDEN_ALLOW_HOST_UPDATE: null })).toEqual({
      WARDEN_ALLOW_HOST_UPDATE: null,
    });
    expect(parseHostFlagOverrides({ WARDEN_ALLOW_HOST_UPDATE: '' })).toEqual({
      WARDEN_ALLOW_HOST_UPDATE: null,
    });
    expect(canonicalHostFlagValue('WARDEN_ALLOW_HOST_UPDATE', 'true')).toBe('1');
    expect(canonicalHostFlagValue('WARDEN_ALLOW_HOST_UPDATE', 'false')).toBe('0');
    expect(parseHostFlagOverrides({ ENABLE_WEB_SYSTEM_UPDATE: 'true' })).toEqual({
      ENABLE_WEB_SYSTEM_UPDATE: '1',
    });
    expect(parseHostFlagOverrides({
      ENABLE_CROWDSEC_NGINX_LUA: 'true',
      UPSTREAM_HEALTH_ON_SAVE: 'false',
      SMTP_SECURE: 'true',
    })).toEqual({
      ENABLE_CROWDSEC_NGINX_LUA: 'true',
      UPSTREAM_HEALTH_ON_SAVE: 'false',
      SMTP_SECURE: 'true',
    });
  });

  it('rejects values the readers would ignore or that are not git names', () => {
    expect(() => parseHostFlagOverrides({ SMTP_SECURE: '1' })).toThrow(/true or false/);
    expect(() => parseHostFlagOverrides({ ENABLE_CROWDSEC_NGINX_LUA: '1' })).toThrow(/true or false/);
    expect(() => parseHostFlagOverrides({ UPSTREAM_HEALTH_ON_SAVE: 'yes' })).toThrow(/true or false/);
    expect(() => parseHostFlagOverrides({ UPDATE_GIT_REMOTE: 'https://user:pass@github.com/a/b' })).toThrow(/git name/);
    expect(() => parseHostFlagOverrides({ UPDATE_GIT_REMOTE: 'origin;rm' })).toThrow(/git name/);
    expect(parseHostFlagOverrides({ UPDATE_GIT_BRANCH: 'feature/foo' })).toEqual({
      UPDATE_GIT_BRANCH: 'feature/foo',
    });
    expect(isGitBranchName('release/1.2')).toBe(true);
    expect(isGitBranchName('../etc')).toBe(false);
    expect(isGitBranchName('feature/../x')).toBe(false);
    expect(isGitBranchName('feature//x')).toBe(false);
    expect(() => parseHostFlagOverrides({ UPDATE_GIT_BRANCH: '../etc' })).toThrow(/branch name/);
    expect(parseHostFlagOverrides({ UPDATE_GIT_REMOTE: ' origin ', UPDATE_GIT_BRANCH: '' })).toEqual({
      UPDATE_GIT_REMOTE: 'origin',
    });
    expect(() => parseHostFlagOverrides(null)).toThrow(/object/);
    expect(() => parseHostFlagOverrides(['ENABLE_WEB_SYSTEM_UPDATE'])).toThrow(/object/);
  });

  it('drops unknown and invalid stored values instead of applying them', () => {
    expect(coerceStoredOverrides({
      NODE_ENV: 'development',
      CONTAINERIZED: 'true',
      SMTP_PASS: 'secret',
      SMTP_SECURE: '1',
      ENABLE_WEB_SYSTEM_UPDATE: 'true',
      WARDEN_ALLOW_HOST_UPDATE: null,
      UPDATE_GIT_BRANCH: '../etc',
    })).toEqual({
      ENABLE_WEB_SYSTEM_UPDATE: '1',
      WARDEN_ALLOW_HOST_UPDATE: null,
    });
    expect(coerceStoredOverrides('{}')).toEqual({});
  });
});

describe('host flag override application', () => {
  beforeEach(() => {
    resetHostFlagBootForTests();
  });

  it('turns the product update on and can still plan host commands', () => {
    const env: HostFlagEnv = {};
    applyHostFlagOverrides(
      { ENABLE_WEB_SYSTEM_UPDATE: '1', WARDEN_ALLOW_HOST_UPDATE: '0' },
      env,
      {},
    );
    expect(env.ENABLE_WEB_SYSTEM_UPDATE).toBe('1');
    expect(webSystemUpdateEnabled(env.ENABLE_WEB_SYSTEM_UPDATE)).toBe(true);
    expect(hostUpdateAllowed(webSystemUpdateEnabled(env.ENABLE_WEB_SYSTEM_UPDATE), env.WARDEN_ALLOW_HOST_UPDATE)).toBe(false);
  });

  it('follows the product flag when host commands are forced unset', () => {
    const env: HostFlagEnv = { WARDEN_ALLOW_HOST_UPDATE: '0', ENABLE_WEB_SYSTEM_UPDATE: '0' };
    applyHostFlagOverrides(
      { ENABLE_WEB_SYSTEM_UPDATE: '1', WARDEN_ALLOW_HOST_UPDATE: null },
      env,
      { WARDEN_ALLOW_HOST_UPDATE: '0', ENABLE_WEB_SYSTEM_UPDATE: '0' },
    );
    expect(env.ENABLE_WEB_SYSTEM_UPDATE).toBe('1');
    expect(env.WARDEN_ALLOW_HOST_UPDATE).toBeUndefined();
    const product = webSystemUpdateEnabled(env.ENABLE_WEB_SYSTEM_UPDATE);
    expect(hostUpdateAllowed(product, env.WARDEN_ALLOW_HOST_UPDATE)).toBe(true);
  });

  it('restores the startup environment when an override is cleared', () => {
    const env: HostFlagEnv = {
      NODE_ENV: 'production',
      PORT: '3001',
      SMTP_SECURE: 'true',
      UPDATE_GIT_BRANCH: 'topic',
    };
    applyHostFlagOverrides({}, env, { SMTP_SECURE: 'false', UPDATE_GIT_BRANCH: 'main' });
    expect(env.NODE_ENV).toBe('production');
    expect(env.PORT).toBe('3001');
    expect(env.SMTP_SECURE).toBe('false');
    expect(env.UPDATE_GIT_BRANCH).toBe('main');
    expect(env.ENABLE_WEB_SYSTEM_UPDATE).toBeUndefined();
  });

  it('applies strict flags and git names without touching other variables', () => {
    const env: HostFlagEnv = { CONTAINERIZED: 'true', VITE_API_URL: 'auto' };
    applyHostFlagOverrides(
      {
        ENABLE_CROWDSEC_NGINX_LUA: 'true',
        UPSTREAM_HEALTH_ON_SAVE: 'false',
        SMTP_SECURE: 'true',
        NFT_APPLY_DISABLED: '1',
        UPDATE_GIT_NO_STASH: '1',
        UPDATE_GIT_REMOTE: 'origin',
        UPDATE_GIT_BRANCH: 'main',
      },
      env,
      {},
    );
    expect(env.ENABLE_CROWDSEC_NGINX_LUA).toBe('true');
    expect(env.UPSTREAM_HEALTH_ON_SAVE).toBe('false');
    expect(env.SMTP_SECURE).toBe('true');
    expect(env.NFT_APPLY_DISABLED).toBe('1');
    expect(env.UPDATE_GIT_NO_STASH).toBe('1');
    expect(env.UPDATE_GIT_REMOTE).toBe('origin');
    expect(env.UPDATE_GIT_BRANCH).toBe('main');
    expect(env.CONTAINERIZED).toBe('true');
    expect(env.VITE_API_URL).toBe('auto');
  });

  it('remembers the process environment from the first apply', () => {
    const env: HostFlagEnv = { WARDEN_ALLOW_HOST_UPDATE: '1', SMTP_SECURE: 'false' };
    applyProcessHostFlagOverrides({ WARDEN_ALLOW_HOST_UPDATE: '0' }, env);
    expect(env.WARDEN_ALLOW_HOST_UPDATE).toBe('0');
    expect(hostUpdateAllowed(true, env.WARDEN_ALLOW_HOST_UPDATE)).toBe(false);
    applyProcessHostFlagOverrides({}, env);
    expect(env.WARDEN_ALLOW_HOST_UPDATE).toBe('1');
    expect(env.SMTP_SECURE).toBe('false');
    expect(hostUpdateAllowed(false, env.WARDEN_ALLOW_HOST_UPDATE)).toBe(true);
  });

  it('leaves inherited process values unset so a later environment change still applies', () => {
    const submitted = parseHostFlagOverrides({
      ENABLE_WEB_SYSTEM_UPDATE: '1',
      WARDEN_ALLOW_HOST_UPDATE: '1',
      UPDATE_GIT_REMOTE: 'origin',
      UPDATE_GIT_BRANCH: 'feature/foo',
      UPDATE_GIT_NO_STASH: '0',
      NFT_APPLY_DISABLED: '0',
      ENABLE_CROWDSEC_NGINX_LUA: 'false',
      UPSTREAM_HEALTH_ON_SAVE: 'false',
      SMTP_SECURE: 'false',
    });
    expect(explicitHostFlagOverrides(submitted, {
      WARDEN_ALLOW_HOST_UPDATE: '1',
      UPDATE_GIT_REMOTE: 'origin',
      UPDATE_GIT_BRANCH: 'feature/foo',
    })).toEqual({
      ENABLE_WEB_SYSTEM_UPDATE: '1',
    });
    expect(explicitHostFlagOverrides(
      parseHostFlagOverrides({ WARDEN_ALLOW_HOST_UPDATE: null, ENABLE_WEB_SYSTEM_UPDATE: '0' }),
      {},
    )).toEqual({});
    expect(explicitHostFlagOverrides(
      parseHostFlagOverrides({ WARDEN_ALLOW_HOST_UPDATE: null }),
      { WARDEN_ALLOW_HOST_UPDATE: 'true' },
    )).toEqual({ WARDEN_ALLOW_HOST_UPDATE: null });
    const env: HostFlagEnv = { WARDEN_ALLOW_HOST_UPDATE: '1', UPDATE_GIT_BRANCH: 'feature/foo' };
    applyHostFlagOverrides(
      explicitHostFlagOverrides(submitted, {
        WARDEN_ALLOW_HOST_UPDATE: '1',
        UPDATE_GIT_BRANCH: 'feature/foo',
      }),
      env,
      { WARDEN_ALLOW_HOST_UPDATE: '1', UPDATE_GIT_BRANCH: 'feature/foo' },
    );
    expect(env.ENABLE_WEB_SYSTEM_UPDATE).toBe('1');
    expect(env.WARDEN_ALLOW_HOST_UPDATE).toBe('1');
    expect(env.UPDATE_GIT_BRANCH).toBe('feature/foo');
  });

  it('reports the effective value and a read-only container label', () => {
    const view = describeHostFlags(
      { ENABLE_WEB_SYSTEM_UPDATE: '1' },
      { ENABLE_WEB_SYSTEM_UPDATE: '0', UPDATE_GIT_BRANCH: 'main' },
      'true',
    );
    expect(view.containerized).toBe(true);
    expect(view.effective.ENABLE_WEB_SYSTEM_UPDATE).toBe('1');
    expect(view.effective.UPDATE_GIT_BRANCH).toBe('main');
    expect(view.effective.SMTP_SECURE).toBeNull();
    expect(describeHostFlags({}, {}, 'false').containerized).toBe(false);
    expect(describeHostFlags({}, {}, undefined).containerized).toBe(false);
    expect(describeHostFlags({ WARDEN_ALLOW_HOST_UPDATE: null }, { WARDEN_ALLOW_HOST_UPDATE: '0' }, undefined).effective.WARDEN_ALLOW_HOST_UPDATE).toBeNull();
  });
});
