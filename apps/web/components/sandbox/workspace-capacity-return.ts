"use client";

import { flushSync } from "react-dom";

/** Only user-initiated navigation. Closing the overlay synchronously makes a
 * hidden expanded chat's existing composer focusable in the same click. */
export function returnToChatFromCapacityStop(input: {
  isDesktopLayout: boolean;
  expanded: boolean;
  closeWorkspace: () => void;
  focusComposer: () => void;
}): void {
  if (input.expanded || !input.isDesktopLayout) {
    flushSync(input.closeWorkspace);
  }
  input.focusComposer();
}
