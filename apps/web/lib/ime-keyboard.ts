/**
 * Do not treat IME candidate selection/confirmation as an application shortcut.
 * Some browsers report isComposing=false on a boundary keydown; 229 is the
 * legacy IME key code for that event (including Enter/Escape). Keep the event's
 * native default behavior intact.
 */
export function isImeComposing(event: {
  isComposing: boolean;
  keyCode: number;
}): boolean {
  return event.isComposing || event.keyCode === 229;
}
