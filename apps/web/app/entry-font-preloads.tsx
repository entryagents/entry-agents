"use client";

import { preload } from "react-dom";
import { ENTRY_FONT_ASSETS } from "./entry-font-assets";

/** Next server-renders this resource hint; React deduplicates client re-renders. */
export function EntryFontPreloads() {
  for (const asset of ENTRY_FONT_ASSETS) {
    if (asset.preload) {
      preload(asset.path, {
        as: "font",
        type: "font/woff2",
        crossOrigin: "anonymous",
      });
    }
  }
  return null;
}
