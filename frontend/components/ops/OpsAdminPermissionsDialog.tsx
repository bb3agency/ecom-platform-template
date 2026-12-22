"use client";

import { useState } from "react";
import { OpsOtpDialog } from "@/components/ops/OpsOtpDialog";
import { OpsPermissionMatrix } from "@/components/ops/OpsPermissionMatrix";
import { OpsReasonField, REASON_MIN_LENGTH } from "@/components/ops/OpsReasonField";
import { KeyValueList, Notice } from "@/components/ui/console";
import { updateMerchantAdminPermissionsClient, type MerchantAdminUserListItem } from "@/lib/ops-client-api";
import { ADMIN_PERMISSIONS } from "@/lib/permissions";

const GRANTABLE: string[] = Object.values(ADMIN_PERMISSIONS);

interface OpsAdminPermissionsDialogProps {
  admin: MerchantAdminUserListItem;
  onClose: () => void;
  onSaved: (message: string) => Promise<void>;
}

/** Changes what one merchant admin may do. Mount it per admin so the form starts from their current set. */
export function OpsAdminPermissionsDialog({ admin, onClose, onSaved }: OpsAdminPermissionsDialogProps) {
  const [permissions, setPermissions] = useState(() => admin.permissions.filter((item) => GRANTABLE.includes(item)));
  const [reason, setReason] = useState("");
  const added = permissions.filter((item) => !admin.permissions.includes(item));
  const removed = admin.permissions.filter((item) => !permissions.includes(item));
  const changed = added.length + removed.length > 0;
  const reasonReady = reason.trim().length >= REASON_MIN_LENGTH;

  const hint =
    permissions.length === 0
      ? "Pick at least one permission. To remove all access, deactivate the admin instead."
      : !changed
        ? "Change at least one permission to continue."
        : `Add a reason of at least ${REASON_MIN_LENGTH} characters to continue.`;

  return (
    <OpsOtpDialog
      open
      onOpenChange={(open) => (!open ? onClose() : undefined)}
      action="admin-permissions-update"
      targetId={admin.id}
      title="Edit permissions"
      description="Applies within 15 minutes, or as soon as they sign in again. Until then their current session keeps its old permissions."
      confirmLabel="Save permissions"
      canProceed={permissions.length > 0 && changed && reasonReady}
      proceedHint={hint}
      onConfirm={async ({ challengeId, otpCode }) => {
        await updateMerchantAdminPermissionsClient({
          adminUserId: admin.id,
          permissions,
          reason: reason.trim(),
          challengeId,
          otpCode,
        });
        await onSaved(`Permissions for ${admin.name} were updated.`);
      }}
    >
      <KeyValueList
        items={[
          { label: "Name", value: admin.name },
          { label: "Email", value: admin.email },
        ]}
      />
      <OpsPermissionMatrix value={permissions} onChange={setPermissions} />
      {changed ? (
        <Notice tone={removed.length > 0 ? "warning" : "info"}>
          {added.length > 0 ? <p className="break-words">Adds {added.join(", ")}.</p> : null}
          {removed.length > 0 ? <p className="break-words">Removes {removed.join(", ")}.</p> : null}
        </Notice>
      ) : null}
      <OpsReasonField id="admin-permissions-reason" value={reason} onChange={setReason} />
    </OpsOtpDialog>
  );
}
