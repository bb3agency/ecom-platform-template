import { describe, expect, it } from 'vitest';
import { hasOpsPermission, normalizeStoredOpsPermissions } from './ops-permissions';

describe('normalizeStoredOpsPermissions', () => {
  it('keeps a read-only grant read-only (no silent upgrade to write)', () => {
    expect(normalizeStoredOpsPermissions(['OPS_READ'])).toEqual(['OPS_READ']);
    expect(hasOpsPermission(normalizeStoredOpsPermissions(['OPS_READ']), 'ops:write')).toBe(false);
    expect(hasOpsPermission(normalizeStoredOpsPermissions(['OPS_READ']), 'ops:read')).toBe(true);
  });

  it('keeps a write grant and returns canonical order', () => {
    expect(normalizeStoredOpsPermissions(['OPS_WRITE', 'OPS_READ'])).toEqual(['OPS_READ', 'OPS_WRITE']);
    expect(normalizeStoredOpsPermissions(['OPS_WRITE'])).toEqual(['OPS_WRITE']);
  });

  it('tolerates casing and surrounding whitespace', () => {
    expect(normalizeStoredOpsPermissions([' ops_write '])).toEqual(['OPS_WRITE']);
  });

  it('collapses duplicates', () => {
    expect(normalizeStoredOpsPermissions(['OPS_READ', 'OPS_READ'])).toEqual(['OPS_READ']);
  });

  it('degrades an empty set to read-only rather than locking the operator out', () => {
    expect(normalizeStoredOpsPermissions([])).toEqual(['OPS_READ']);
    expect(normalizeStoredOpsPermissions(undefined)).toEqual(['OPS_READ']);
    expect(normalizeStoredOpsPermissions(null)).toEqual(['OPS_READ']);
  });

  it('drops unrecognised values and degrades to read-only when nothing is left', () => {
    expect(normalizeStoredOpsPermissions(['OPS_APPROVE'])).toEqual(['OPS_READ']);
    expect(normalizeStoredOpsPermissions(['OTHER_PERMISSION', 'OPS_WRITE'])).toEqual(['OPS_WRITE']);
  });

  it('never grants write to a set that does not contain it', () => {
    for (const stored of [[], ['OPS_READ'], ['OPS_APPROVE'], ['nonsense']]) {
      expect(hasOpsPermission(normalizeStoredOpsPermissions(stored), 'ops:write')).toBe(false);
    }
  });
});
