import type { Metadata } from "next";
import type { ReactNode } from "react";

export const metadata: Metadata = {
  title: "Profile",
  description: "Your Entry profile and activity overview.",
};

export default function ProfileLayout({ children }: { children: ReactNode }) {
  return children;
}
