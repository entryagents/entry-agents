"use client";

import { useSession } from "@/hooks/use-session";
import { AdminAlertBanner } from "./admin-alert-banner";
import { AdminQuickJump } from "./admin-quick-jump";
import { AdminSubNav } from "./admin-sub-nav";
import { NotFoundState } from "./not-found-state";

/**
 * Shared shell for every /settings/admin/* route: the admin gate,
 * heading, quick-jump user search, sub-nav, and the live model-error
 * alert banner. Individual pages only render their own section content.
 */
export default function AdminLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const { isAdmin, loading } = useSession();

  if (loading) {
    return null;
  }

  if (!isAdmin) {
    return <NotFoundState />;
  }

  return (
    <div className="space-y-6">
      <div className="space-y-3">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <h1 className="text-2xl font-medium tracking-tight text-foreground">
            Admin
          </h1>
          <AdminQuickJump />
        </div>
        <AdminSubNav />
      </div>
      <AdminAlertBanner />
      {children}
    </div>
  );
}
