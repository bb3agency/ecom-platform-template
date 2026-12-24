"use client";

import { useState } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import type { z } from "zod";
import { OpsPermissionMatrix } from "@/components/ops/OpsPermissionMatrix";
import { OpsField } from "@/components/ops/ui/ops-ui";
import { Notice } from "@/components/ui/console";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SheetBody, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { getApiErrorMessageWithHint } from "@/lib/error-messages";
import { ADMIN_PERMISSIONS } from "@/lib/permissions";
import { createAdminInviteClient } from "@/lib/ops-client-api";
import {
  baseSchema,
  defaultOrigin,
  fieldProps,
  type InviteFormProps,
} from "@/components/ops/ops-invite-form-utils";

const DEFAULT_PERMISSIONS = [
  ADMIN_PERMISSIONS.dashboardRead,
  ADMIN_PERMISSIONS.productsRead,
  ADMIN_PERMISSIONS.ordersRead,
  ADMIN_PERMISSIONS.inventoryRead,
  ADMIN_PERMISSIONS.settingsRead,
  ADMIN_PERMISSIONS.analyticsRead,
];

export function OpsAdminInviteForm({ onCreated, onCancel }: InviteFormProps) {
  const [permissions, setPermissions] = useState<string[]>(DEFAULT_PERMISSIONS);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const form = useForm<z.infer<typeof baseSchema>>({
    resolver: zodResolver(baseSchema),
    defaultValues: { name: "", email: "", setupBaseUrl: defaultOrigin() },
    mode: "onTouched",
  });
  const { errors, isSubmitting } = form.formState;

  const onSubmit = form.handleSubmit(async (values) => {
    if (permissions.length === 0) {
      setSubmitError("Pick at least one permission.");
      return;
    }
    setSubmitError(null);
    try {
      const result = await createAdminInviteClient({
        name: values.name.trim(),
        email: values.email.trim(),
        setupBaseUrl: new URL(values.setupBaseUrl).origin,
        permissions,
      });
      onCreated(
        `Invite emailed to ${values.email.trim()} with ${result.permissions.length} permissions. The setup link expires ${new Date(result.expiresAt).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}.`,
      );
    } catch (err) {
      setSubmitError(getApiErrorMessageWithHint(err));
    }
  });

  return (
    <form onSubmit={onSubmit} className="flex min-h-0 flex-1 flex-col" noValidate>
      <SheetHeader>
        <SheetTitle>Invite a merchant admin</SheetTitle>
        <SheetDescription>
          They set up their account at /admin/setup. Re-inviting a deactivated admin restores the same account.
        </SheetDescription>
      </SheetHeader>
      <SheetBody className="flex flex-col gap-4">
        <OpsField label="Name" htmlFor="invite-admin-name" error={errors.name?.message}>
          <Input {...fieldProps("invite-admin-name", errors.name?.message)} autoComplete="off" {...form.register("name")} />
        </OpsField>
        <OpsField label="Email" htmlFor="invite-admin-email" error={errors.email?.message}>
          <Input {...fieldProps("invite-admin-email", errors.email?.message)} type="email" inputMode="email" autoComplete="off" {...form.register("email")} />
        </OpsField>
        <OpsField
          label="Site address"
          htmlFor="invite-admin-url"
          hint="Where the setup link points. Usually this site."
          error={errors.setupBaseUrl?.message}
        >
          <Input {...fieldProps("invite-admin-url", errors.setupBaseUrl?.message)} inputMode="url" {...form.register("setupBaseUrl")} />
        </OpsField>

        <OpsPermissionMatrix value={permissions} onChange={setPermissions} />
        {submitError ? <Notice tone="danger">{submitError}</Notice> : null}
      </SheetBody>
      <SheetFooter>
        <Button type="button" variant="outline" onClick={onCancel} disabled={isSubmitting}>
          Cancel
        </Button>
        <Button type="submit" loading={isSubmitting}>
          Send invite
        </Button>
      </SheetFooter>
    </form>
  );
}
