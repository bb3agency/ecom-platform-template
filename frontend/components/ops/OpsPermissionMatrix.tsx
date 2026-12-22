"use client";

import { Button } from "@/components/ui/button";
import { ADMIN_PERMISSIONS } from "@/lib/permissions";

const ALL_ADMIN_PERMISSIONS: string[] = Object.values(ADMIN_PERMISSIONS);
const READ_ONLY_PERMISSIONS = ALL_ADMIN_PERMISSIONS.filter((permission) => permission.endsWith(":read"));

/** "orders:read" → area "orders", action "read". Grouped so the form reads as a matrix, not 25 loose boxes. */
const PERMISSION_GROUPS: Array<{ area: string; permissions: string[] }> = (() => {
  const groups = new Map<string, string[]>();
  for (const permission of ALL_ADMIN_PERMISSIONS) {
    const area = permission.split(":")[0] ?? permission;
    groups.set(area, [...(groups.get(area) ?? []), permission]);
  }
  return [...groups.entries()].map(([area, permissions]) => ({ area, permissions }));
})();

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

interface OpsPermissionMatrixProps {
  value: string[];
  onChange: (permissions: string[]) => void;
}

/** Every permission a merchant admin can hold, grouped by area. */
export function OpsPermissionMatrix({ value, onChange }: OpsPermissionMatrixProps) {
  function toggle(permission: string) {
    onChange(value.includes(permission) ? value.filter((item) => item !== permission) : [...value, permission]);
  }

  return (
    <fieldset className="flex min-w-0 flex-col gap-3">
      <legend className="text-sm font-medium text-foreground">Permissions</legend>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
        <span className="text-muted-foreground tabular">{value.length} selected</span>
        <Button type="button" variant="link" size="sm" className="h-auto px-0" onClick={() => onChange(READ_ONLY_PERMISSIONS)}>
          View only
        </Button>
        <Button type="button" variant="link" size="sm" className="h-auto px-0" onClick={() => onChange(ALL_ADMIN_PERMISSIONS)}>
          Everything
        </Button>
        <Button type="button" variant="link" size="sm" className="h-auto px-0" onClick={() => onChange([])}>
          None
        </Button>
      </div>
      <div className="divide-y divide-border rounded-lg border border-border">
        {PERMISSION_GROUPS.map((group) => (
          <div key={group.area} className="flex min-w-0 flex-col gap-1.5 px-3 py-2.5 sm:flex-row sm:items-center sm:gap-4">
            <p className="w-28 shrink-0 text-sm font-medium text-foreground">{capitalize(group.area)}</p>
            <div className="flex min-w-0 flex-wrap gap-x-4 gap-y-1">
              {group.permissions.map((permission) => {
                const action = permission.split(":")[1] ?? permission;
                return (
                  <label key={permission} className="flex min-h-9 cursor-pointer items-center gap-2 text-sm text-foreground">
                    <input
                      type="checkbox"
                      checked={value.includes(permission)}
                      onChange={() => toggle(permission)}
                      className="size-4 accent-primary"
                      aria-label={`${capitalize(group.area)}: ${action}`}
                    />
                    {capitalize(action)}
                  </label>
                );
              })}
            </div>
          </div>
        ))}
      </div>
    </fieldset>
  );
}
