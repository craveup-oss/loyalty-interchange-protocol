/** The open section's heading. It takes focus when a section opens. */
export const SECTION_HEADING_ID = "settings-section";

/** A section's card on the overview. It takes focus back when that section is left. */
export function sectionCardId(sectionId: string): string {
  return `settings-card-${sectionId}`;
}

/**
 * The link that was clicked is gone once Settings shows something else, so
 * focus has to be put somewhere. Returns the id of the element to focus.
 */
export function focusAfterMove(from: string | undefined, to: string | undefined): string | undefined {
  if (from === to) return undefined;
  if (to !== undefined) return SECTION_HEADING_ID;
  return from === undefined ? undefined : sectionCardId(from);
}
