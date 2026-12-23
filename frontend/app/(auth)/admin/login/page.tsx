"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense } from "react";
import { AdminGuestOnly } from "@/components/auth/AdminGuestOnly";
import { AdminLoginForm } from "@/components/auth/AdminLoginForm";
import type { AuthSession } from "@/types/user";
import { useAuthStore } from "@/stores/auth";
import { resetAuthSessionRestoreState } from "@/hooks/use-auth-session-restore";
import { isSessionEndedSignIn, safeAdminNextPath } from "@/lib/admin-auth-navigation";

function AdminLoginContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const setSession = useAuthStore((state) => state.setSession);
  const sessionEnded = isSessionEndedSignIn(searchParams);
  const enrollmentHint = searchParams.get("mfaEnrollment") === "1";
  // Return to the admin page that sent us here (validated: same-origin /admin paths only).
  const nextPath = safeAdminNextPath(searchParams.get("next"));

  const handleSuccess = async (session: AuthSession) => {
    resetAuthSessionRestoreState();
    setSession(session.accessToken, session.user);
    // Keep the in-memory session — a hard reload would wipe Zustand and force
    // cookie restore, which races with guest restore on this page.
    router.replace(nextPath);
  };

  return (
    <AdminGuestOnly redirectTo={nextPath}>
      <div className="flex min-w-0 flex-col gap-6 rounded-lg border border-border p-5 sm:p-8">
        <div>
          <h1 className="font-heading text-2xl font-semibold">Admin sign in</h1>
          <p className="mt-2 text-sm text-muted-foreground">
            Merchant admin access only. Use your admin email and password.
          </p>
        </div>

        {sessionEnded ? (
          <p
            role="status"
            className="rounded-md border border-border bg-muted/40 px-3 py-2 text-sm text-foreground"
          >
            Your session ended. Changes you had not saved yet were not saved. Sign in to continue.
          </p>
        ) : null}

        <AdminLoginForm onSuccess={handleSuccess} enrollmentHint={enrollmentHint} />

        <div className="grid gap-2 text-center text-sm">
          <Link
            href="/login"
            className="text-muted-foreground underline-offset-4 hover:underline"
          >
            Customer sign in
          </Link>
          <Link href="/" className="text-primary underline-offset-4 hover:underline">
            Back to store
          </Link>
        </div>
      </div>
    </AdminGuestOnly>
  );
}

export default function AdminLoginPage() {
  return (
    <Suspense
      fallback={<p className="text-sm text-muted-foreground">Loading admin sign in...</p>}
    >
      <AdminLoginContent />
    </Suspense>
  );
}
