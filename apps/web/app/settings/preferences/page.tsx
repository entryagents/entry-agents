import type { Metadata } from "next";
import { PreferencesLoadGate } from "../_components/preferences-load-gate";
import { EmailNotificationsCard } from "../email-notifications-card";
import { PreferencesSection } from "../preferences-section";

export const metadata: Metadata = {
  title: "Preferences",
  description: "Adjust Entry Agent preferences and behavior.",
};

export default function PreferencesPage() {
  return (
    <div className="space-y-8">
      <div className="space-y-1">
        <h1 className="text-2xl font-semibold tracking-tight text-foreground">
          Preferences
        </h1>
        <p className="text-sm text-muted-foreground">
          Control workspace defaults, tool approvals, and notifications
        </p>
      </div>
      <PreferencesLoadGate>
        <div className="space-y-8">
          <PreferencesSection />
          <EmailNotificationsCard />
        </div>
      </PreferencesLoadGate>
    </div>
  );
}
