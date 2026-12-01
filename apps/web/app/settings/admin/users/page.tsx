"use client";

import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { AdminSignupsSection } from "../admin-signups-section";
import { AdminUserLookupSection } from "../admin-user-lookup-section";
import { AdminAudienceGeoPanel } from "../components/admin-audience-geo-panel";
import { AdminRetentionPanel } from "../components/admin-retention-panel";

export default function AdminUsersPage() {
  return (
    <Tabs defaultValue="directory" className="space-y-4">
      <TabsList className="h-auto w-full flex-wrap justify-start gap-1 rounded-lg border border-border/80 bg-muted/25 p-1">
        <TabsTrigger value="directory" className="text-xs">
          Directory &amp; search
        </TabsTrigger>
        <TabsTrigger value="retention" className="text-xs">
          Retention &amp; power users
        </TabsTrigger>
        <TabsTrigger value="audience" className="text-xs">
          Audience &amp; geo
        </TabsTrigger>
      </TabsList>

      <TabsContent value="directory" className="space-y-6">
        <AdminUserLookupSection />
        <AdminSignupsSection />
      </TabsContent>

      <TabsContent value="retention" className="space-y-6">
        <AdminRetentionPanel />
      </TabsContent>

      <TabsContent value="audience" className="space-y-6">
        <AdminAudienceGeoPanel />
      </TabsContent>
    </Tabs>
  );
}
