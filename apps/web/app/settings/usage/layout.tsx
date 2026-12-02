import type { Metadata } from "next";
import type { ReactNode } from "react";

export const metadata: Metadata = {
  title: "Usage",
  description: "Inspect your Entry model token usage and spend history.",
};

export default function UsageLayout({ children }: { children: ReactNode }) {
  return children;
}
