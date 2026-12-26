import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { sanitizeInternalRedirect } from "@/lib/redirect-safety";
import { getServerSession } from "@/lib/session/get-server-session";
import { LoginShell } from "./login-shell";

/**
 * Dedicated sign-in route (`?next=` carries a same-origin post-login destination).
 */
export const metadata: Metadata = {
  title: "Sign in",
  description:
    "Sign in with Vercel, Google, or GitHub to open your cloud engineering workspaces.",
  alternates: {
    canonical: "/login",
  },
  openGraph: {
    url: "/login",
    title: "Sign in | Entry Agents",
    description:
      "Sign in with Vercel, Google, or GitHub to open your cloud engineering workspaces.",
  },
  twitter: {
    title: "Sign in | Entry Agents",
  },
};

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string | string[] }>;
}) {
  const params = await searchParams;
  const nextParam = Array.isArray(params.next) ? params.next[0] : params.next;

  // Only accept same-origin paths as the post-login destination.
  const callbackUrl = sanitizeInternalRedirect(nextParam, "/chats");

  const session = await getServerSession();
  if (session?.user) {
    redirect(callbackUrl);
  }

  const isPricingReturn = callbackUrl.startsWith("/pricing");

  return (
    <LoginShell callbackUrl={callbackUrl} isPricingReturn={isPricingReturn} />
  );
}
