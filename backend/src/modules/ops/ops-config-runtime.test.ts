import { afterEach, describe, expect, it } from 'vitest';
import { encryptOpsConfigValue } from '@common/security/ops-config-crypto';
import { applyOpsConfigRuntimeOverlay, deploymentEnvValue } from './ops-config-runtime';

const originalEnv = { ...process.env };

afterEach(() => {
  process.env = { ...originalEnv };
});

function prismaWithRows(rows: Array<{ secretKey: string; encryptedValue: string; isActive?: boolean }>) {
  return {
    opsConfigSecret: {
      findMany: async () => rows
    }
  };
}

describe('applyOpsConfigRuntimeOverlay', () => {
  it('applies DB values over env for runtime overlay keys', async () => {
    process.env.OPS_DB_ENCRYPTION_KEY = 'test-overlay-key';
    process.env.RAZORPAY_KEY_ID = 'env_value';

    const report = await applyOpsConfigRuntimeOverlay(prismaWithRows([
      { secretKey: 'RAZORPAY_KEY_ID', encryptedValue: encryptOpsConfigValue('db_value') }
    ]));

    expect(process.env.RAZORPAY_KEY_ID).toBe('db_value');
    expect(report.appliedKeys).toEqual(['RAZORPAY_KEY_ID']);
  });

  it('remembers what the .env file held for a key it replaced', async () => {
    process.env.OPS_DB_ENCRYPTION_KEY = 'test-overlay-key';
    process.env.RESEND_FROM = 'env@example.com';
    delete process.env.RESEND_API_KEY;

    await applyOpsConfigRuntimeOverlay(prismaWithRows([
      { secretKey: 'RESEND_FROM', encryptedValue: encryptOpsConfigValue('db@example.com') },
      { secretKey: 'RESEND_API_KEY', encryptedValue: encryptOpsConfigValue('re_db') }
    ]));

    expect(process.env.RESEND_API_KEY).toBe('re_db');
    expect(deploymentEnvValue('RESEND_FROM')).toBe('env@example.com');
    expect(deploymentEnvValue('RESEND_API_KEY')).toBeUndefined();
  });

  it('skips bootstrap keys even when present in DB', async () => {
    process.env.OPS_DB_ENCRYPTION_KEY = 'test-overlay-key';
    process.env.DATABASE_URL = 'postgres://env';

    const report = await applyOpsConfigRuntimeOverlay(prismaWithRows([
      { secretKey: 'DATABASE_URL', encryptedValue: encryptOpsConfigValue('postgres://db') },
      { secretKey: 'REDIS_URL', encryptedValue: encryptOpsConfigValue('redis://db') },
      { secretKey: 'OPS_DB_ENCRYPTION_KEY', encryptedValue: encryptOpsConfigValue('db-key') }
    ]));

    expect(process.env.DATABASE_URL).toBe('postgres://env');
    expect(report.skippedBootstrapKeys).toEqual(['DATABASE_URL', 'REDIS_URL', 'OPS_DB_ENCRYPTION_KEY']);
    expect(report.appliedKeys).toEqual([]);
  });

  it('skips unknown keys', async () => {
    process.env.OPS_DB_ENCRYPTION_KEY = 'test-overlay-key';

    const report = await applyOpsConfigRuntimeOverlay(prismaWithRows([
      { secretKey: 'UNKNOWN_SECRET', encryptedValue: encryptOpsConfigValue('value') }
    ]));

    expect(process.env.UNKNOWN_SECRET).toBeUndefined();
    expect(report.skippedUnknownKeys).toEqual(['UNKNOWN_SECRET']);
  });

  it.each(['production', 'development'])('starts with saved values of settings that no longer exist (%s)', async (nodeEnv) => {
    process.env.OPS_DB_ENCRYPTION_KEY = 'test-overlay-key';
    process.env.NODE_ENV = nodeEnv;
    process.env.EMAIL_PROVIDER = 'resend';

    const report = await applyOpsConfigRuntimeOverlay(prismaWithRows([
      { secretKey: 'EMAIL_PROVIDER', encryptedValue: encryptOpsConfigValue('resend') },
      { secretKey: 'SHIPROCKET_WEBHOOK_MAX_SKEW_SECONDS', encryptedValue: 'not readable' },
      { secretKey: 'RAZORPAY_KEY_ID', encryptedValue: encryptOpsConfigValue('db_value') }
    ]));

    expect(report).toMatchObject({ appliedKeys: ['RAZORPAY_KEY_ID'], failedKeys: [] });
  });

  it('skips NODE_ENV and CLIENT_ID even when present in DB (not overlay keys)', async () => {
    process.env.OPS_DB_ENCRYPTION_KEY = 'test-overlay-key';
    process.env.NODE_ENV = 'production';
    process.env.CLIENT_ID = 'original-client';

    const report = await applyOpsConfigRuntimeOverlay(prismaWithRows([
      { secretKey: 'NODE_ENV', encryptedValue: encryptOpsConfigValue('development') },
      { secretKey: 'CLIENT_ID', encryptedValue: encryptOpsConfigValue('hacked-client') }
    ]));

    expect(process.env.NODE_ENV).toBe('production');
    expect(process.env.CLIENT_ID).toBe('original-client');
    expect(report.skippedUnknownKeys).toEqual(['NODE_ENV', 'CLIENT_ID']);
    expect(report.appliedKeys).toEqual([]);
  });

  it('records decrypt failures in development-like runtime without applying value', async () => {
    process.env.NODE_ENV = 'test';
    process.env.OPS_DB_ENCRYPTION_KEY = 'test-overlay-key';
    delete process.env.RAZORPAY_KEY_ID;

    const report = await applyOpsConfigRuntimeOverlay(prismaWithRows([
      { secretKey: 'RAZORPAY_KEY_ID', encryptedValue: 'malformed' }
    ]));

    expect(process.env.RAZORPAY_KEY_ID).toBeUndefined();
    expect(report.failedKeys).toEqual(['RAZORPAY_KEY_ID']);
  });
});
