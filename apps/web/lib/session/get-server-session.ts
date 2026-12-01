import { headers } from "next/headers";
import { cache } from "react";
import { auth } from "@/lib/auth/config";
import { recordUserClientTelemetry } from "@/lib/telemetry/client-geo";
import type { Session } from "./types";

function extractUsername(user: {
  name?: string | null;
  [key: string]: unknown;
}): string {
  if (typeof user.username === "string" && user.username) {
    return user.username;
  }
  return user.name ?? "";
}

export const getServerSession = cache(
  async (): Promise<Session | undefined> => {
    const reqHeaders = await headers();
    const baSession = await auth.api.getSession({
      headers: reqHeaders,
    });

    if (!baSession?.user) {
      return undefined;
    }

    recordUserClientTelemetry(
      baSession.user.id,
      baSession.session?.id,
      reqHeaders,
    );

    return {
      created: baSession.session.createdAt.getTime(),
      authProvider: "vercel",
      user: {
        id: baSession.user.id,
        username: extractUsername(baSession.user),
        email: baSession.user.email ?? undefined,
        avatar: baSession.user.image ?? "",
        name: baSession.user.name ?? undefined,
      },
    };
  },
);
