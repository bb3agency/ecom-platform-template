import { decryptOpsConfigValue } from '@common/security/ops-config-crypto';
import { isOpsConfigBootstrapKey, isOpsConfigKnownKey, isOpsConfigRuntimeOverlayKey } from './ops-config-contract';

type OpsConfigSecretRow = {
  secretKey: string;
  encryptedValue: string;
};

export type OpsConfigRuntimePrismaLike = {
  opsConfigSecret: {
    findMany(args: { where: { isActive: true } }): Promise<OpsConfigSecretRow[]>;
  };
};

export type OpsConfigRuntimeOverlayReport = {
  appliedKeys: string[];
  skippedBootstrapKeys: string[];
  skippedUnknownKeys: string[];
  failedKeys: string[];
};

function isProductionLikeRuntime(): boolean {
  const env = (process.env.NODE_ENV ?? 'development').trim().toLowerCase();
  return env !== 'development' && env !== 'test';
}

/** What the deployment environment held for the keys the overlay replaced. */
const replacedEnv = new Map<string, string | undefined>();

/** Every key the overlay replaced at startup, with what the deployment environment held for it. */
export function replacedDeploymentEnv(): ReadonlyMap<string, string | undefined> {
  return replacedEnv;
}

/** The value a key goes back to after a restart when its saved ops value is cleared. */
export function deploymentEnvValue(key: string): string | undefined {
  return replacedEnv.has(key) ? replacedEnv.get(key) : process.env[key];
}

export async function applyOpsConfigRuntimeOverlay(
  prisma: OpsConfigRuntimePrismaLike
): Promise<OpsConfigRuntimeOverlayReport> {
  const report: OpsConfigRuntimeOverlayReport = {
    appliedKeys: [],
    skippedBootstrapKeys: [],
    skippedUnknownKeys: [],
    failedKeys: []
  };

  const rows = await prisma.opsConfigSecret.findMany({ where: { isActive: true } });

  for (const row of rows) {
    const key = row.secretKey;
    if (isOpsConfigBootstrapKey(key)) {
      report.skippedBootstrapKeys.push(key);
      continue;
    }
    if (!isOpsConfigKnownKey(key) || !isOpsConfigRuntimeOverlayKey(key)) {
      report.skippedUnknownKeys.push(key);
      continue;
    }

    try {
      const value = decryptOpsConfigValue(row.encryptedValue);
      if (!replacedEnv.has(key)) replacedEnv.set(key, process.env[key]);
      process.env[key] = value;
      report.appliedKeys.push(key);
    } catch (error) {
      report.failedKeys.push(key);
      if (isProductionLikeRuntime()) {
        throw error;
      }
    }
  }

  return report;
}
