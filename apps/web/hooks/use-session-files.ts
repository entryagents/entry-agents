"use client";

import useSWR from "swr";
import { fetcher } from "@/lib/swr";
import type { FilesResponse } from "@/app/api/sessions/[sessionId]/files/route";

export function parseSessionFilesResponse(value: unknown): FilesResponse {
  const files = (value as { files?: unknown } | null)?.files;
  if (
    !Array.isArray(files) ||
    files.length > 5000 || // The files endpoint caps a listing at 5,000 entries.
    !files.every(
      (file) =>
        file &&
        typeof file.value === "string" &&
        file.value.length > 0 &&
        typeof file.display === "string" &&
        typeof file.isDirectory === "boolean",
    )
  )
    throw new Error("Could not load files.");
  return { files };
}

const fetchSessionFiles = async (url: string) =>
  parseSessionFilesResponse(await fetcher<unknown>(url));

export interface UseSessionFilesReturn {
  files: FilesResponse["files"] | null;
  isLoading: boolean;
  error: string | null;
  refresh: () => Promise<FilesResponse | undefined>;
}

export function useSessionFiles(
  sessionId: string,
  sandboxConnected: boolean,
): UseSessionFilesReturn {
  const { data, error, isLoading, mutate } = useSWR<FilesResponse>(
    sandboxConnected ? `/api/sessions/${sessionId}/files` : null,
    fetchSessionFiles,
    {
      revalidateOnFocus: false,
    },
  );

  return {
    files: data?.files ?? null,
    isLoading,
    error: error ? error.message || "Could not load files." : null,
    refresh: mutate,
  };
}
