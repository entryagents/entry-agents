"use client";

import { isImeComposing } from "@/lib/ime-keyboard";
import type { ThemePreference } from "@/app/providers";
import {
  type ComponentType,
  useEffect,
  useLayoutEffect,
  useState,
} from "react";
import { toast } from "sonner";

interface DialogProps {
  theme: ThemePreference;
  setTheme: (theme: ThemePreference) => void;
  open: boolean;
  setOpen: (open: boolean) => void;
}

export function CommandPalette({
  theme,
  setTheme,
}: Pick<DialogProps, "theme" | "setTheme">) {
  const [open, setOpen] = useState(false);
  const [Palette, setPalette] = useState<ComponentType<DialogProps> | null>(
    null,
  );

  // Leave the event owner in the eager shell: the first shortcut or trigger
  // must open the dialog even when its code has not been downloaded yet.
  useLayoutEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return;
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.shiftKey &&
        !event.altKey &&
        event.key.toLowerCase() === "k"
      ) {
        event.preventDefault();
        setOpen((prev) => !prev);
      } else if (!Palette && event.key === "Escape") {
        setOpen(false);
      }
    };
    const handleOpenEvent = () => setOpen(true);
    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("entry:open-command-palette", handleOpenEvent);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("entry:open-command-palette", handleOpenEvent);
    };
  }, [Palette]);

  useEffect(() => {
    if (!open || Palette) return;
    let active = true;
    void import("./command-palette-dialog")
      .then(({ CommandPaletteDialog }) => {
        if (active) setPalette(() => CommandPaletteDialog);
      })
      .catch(() => {
        if (!active) return;
        setOpen(false);
        toast.error("Command palette couldn't load. Try opening it again.");
      });
    return () => {
      active = false;
    };
  }, [open, Palette]);

  // Keep the loaded dialog mounted on close so Radix retains its existing
  // close animation, focus restoration and account-observer cleanup.
  if (Palette) {
    return (
      <Palette
        theme={theme}
        setTheme={setTheme}
        open={open}
        setOpen={setOpen}
      />
    );
  }

  return open ? (
    <p
      role="status"
      className="fixed bottom-4 left-1/2 z-50 -translate-x-1/2 rounded-full border bg-background px-3 py-1 text-xs text-muted-foreground shadow-sm"
    >
      Opening command palette…
    </p>
  ) : null;
}
