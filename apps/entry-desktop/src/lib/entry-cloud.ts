import type { EntryModel, EntryUser } from "@/types";

export async function fetchEntryAccount(
  serverUrl: string,
  token: string,
): Promise<EntryUser | null> {
  if (!token.trim()) return null;
  const base = serverUrl.replace(/\/+$/, "");
  const res = await fetch(`${base}/api/desktop/me`, {
    headers: { Authorization: `Bearer ${token.trim()}` },
  });
  if (!res.ok) return null;
  const data = (await res.json()) as {
    user?: { id: string; email: string; name: string };
    plan?: { name?: string };
    balanceCents?: number;
  };
  if (!data.user) return null;
  return {
    ...data.user,
    planName: data.plan?.name,
    balanceCents: data.balanceCents,
  };
}

export async function fetchEntryModels(
  serverUrl: string,
  token: string,
): Promise<EntryModel[]> {
  if (!token.trim()) return [];
  const base = serverUrl.replace(/\/+$/, "");
  const res = await fetch(`${base}/api/desktop/models`, {
    headers: { Authorization: `Bearer ${token.trim()}` },
  });
  if (!res.ok) return [];
  const data = (await res.json()) as { models?: EntryModel[] };
  return data.models ?? [];
}
