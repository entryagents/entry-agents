import type { Metadata } from "next";
import type { ReactNode } from "react";

export const metadata: Metadata = {
  title: "Billing",
  description: "Manage your Entry plan, credits, and usage limits.",
};

export default function BillingLayout({ children }: { children: ReactNode }) {
  return children;
}
