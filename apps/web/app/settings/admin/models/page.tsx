"use client";

import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { AdminAutoModeSection } from "../admin-auto-mode-section";
import { AdminFreeTierGateSection } from "../admin-free-tier-gate-section";
import { AdminModelsSection } from "../admin-models-section";
import { AdminImageModelSection } from "../admin-image-model-section";
import { AdminModelsInsightsPanel } from "../components/admin-models-insights-panel";

export default function AdminModelsPage() {
  return (
    <Tabs defaultValue="controls" className="space-y-4">
      <TabsList className="h-auto w-full flex-wrap justify-start gap-1 rounded-lg border border-border/80 bg-muted/25 p-1">
        <TabsTrigger value="controls" className="text-xs">
          Controls &amp; catalog
        </TabsTrigger>
        <TabsTrigger value="insights" className="text-xs">
          Pricing &amp; benchmarks
        </TabsTrigger>
      </TabsList>

      <TabsContent value="controls" className="space-y-6">
        <AdminFreeTierGateSection />
        <AdminAutoModeSection />
        <AdminImageModelSection />
        <AdminModelsSection />
      </TabsContent>

      <TabsContent value="insights" className="space-y-6">
        <AdminModelsInsightsPanel />
      </TabsContent>
    </Tabs>
  );
}
