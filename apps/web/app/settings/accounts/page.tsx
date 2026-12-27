import type { Metadata } from "next";
import { Suspense } from "react";
import { ProviderAccountsGate } from "../_components/provider-accounts-gate";
import { AccountsSection, AccountsSectionSkeleton } from "../accounts-section";
import { ActiveSessionsSection } from "../active-sessions-section";
import { ProviderConnectionsSection } from "../provider-connections-section";
import { VercelSection, VercelSectionSkeleton } from "../vercel-section";

export const metadata: Metadata = {
  title: "Accounts",
  description:
    "Manage your linked GitHub, Vercel, and Google authentication connections.",
};

export default function AccountsPage() {
  return (
    <div className="mx-auto max-w-3xl space-y-8">
      <header className="space-y-1">
        <h1 className="text-xl font-medium tracking-tight text-foreground">
          Connected accounts
        </h1>
        <p className="text-sm text-muted-foreground">
          Manage sign-in providers, repository access, and active sessions
        </p>
      </header>

      <section className="space-y-3">
        <h2 className="text-xs font-medium text-muted-foreground">
          Sign-in &amp; deployments
        </h2>
        <div className="divide-y divide-border/60 overflow-hidden rounded-xl border border-border/70 bg-card">
          <ProviderAccountsGate>
            <Suspense fallback={<VercelSectionSkeleton />}>
              <VercelSection />
            </Suspense>
            <ProviderConnectionsSection />
          </ProviderAccountsGate>
        </div>
      </section>

      <section className="space-y-3">
        <h2 className="text-xs font-medium text-muted-foreground">
          Repositories
        </h2>
        <Suspense fallback={<AccountsSectionSkeleton />}>
          <AccountsSection />
        </Suspense>
      </section>

      <section className="space-y-3">
        <h2 className="text-xs font-medium text-muted-foreground">
          Active sessions
        </h2>
        <ActiveSessionsSection />
      </section>
    </div>
  );
}
