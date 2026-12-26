/** Clear only the exact acknowledged draft. A user may edit it while the
 * server is accepting a previous submission. */
export function canClearAcknowledgedDraft<T>(
  accepted: boolean,
  submitted: {
    input: string;
    images: T;
    textAttachments: unknown;
    selectedSkills: unknown;
  },
  current: {
    input: string;
    images: T;
    textAttachments: unknown;
    selectedSkills: unknown;
  },
) {
  return (
    accepted &&
    current.input === submitted.input &&
    current.images === submitted.images &&
    current.textAttachments === submitted.textAttachments &&
    current.selectedSkills === submitted.selectedSkills
  );
}

export function acknowledgedReviewCommentIds(
  accepted: boolean,
  submitted: Array<{ id: string; text: string }>,
  current: Array<{ id: string; text: string }>,
): string[] {
  if (!accepted) return [];
  return submitted
    .filter((comment) =>
      current.some((c) => c.id === comment.id && c.text === comment.text),
    )
    .map((c) => c.id);
}
