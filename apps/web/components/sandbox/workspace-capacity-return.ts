"use client";

import { flushSync } from "react-dom";

/** Only user-initiated navigation. Closing the overlay synchronously makes a
 * hidden expanded chat's existing composer focusable in the same click. */
export function returnToChatFromCapacityStop(input: {
  viewportWidth: number;
  expanded: boolean;
  closeWorkspace: () => void;
  focusComposer: () => void;
}): void {
  if (input.expanded || input.viewportWidth < 1024) {
    flushSync(input.closeWorkspace);
  }
  input.focusComposer();
}
