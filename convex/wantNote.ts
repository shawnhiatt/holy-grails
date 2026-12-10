/**
 * Discogs can't empty a want's note through its API (found with a live edit,
 * 2026-12-09). POST /users/{u}/wants/{id} answers 200 and leaves the old note
 * in place when `notes` is "", null, or only whitespace (a no-break space
 * included), as JSON or as a query parameter. The one way that keeps the want
 * and its date_added is to replace the note with a character that isn't
 * whitespace and can't be seen. discogs.com then shows it as blank.
 */
export const BLANK_NOTE = "\u200b"; // zero-width space

/** True when a note has nothing in it to see. JS `trim` doesn't drop U+200B. */
export function isBlankNote(note: string): boolean {
  return note.replace(/[\s\u200b]/g, "") === "";
}

/** What to send Discogs for a note; a blank one becomes the invisible one. */
export function noteForDiscogs(note: string): string {
  return isBlankNote(note) ? BLANK_NOTE : note;
}

/** A note as Discogs returns it, with a blank or missing one as "". */
export function noteFromDiscogs(note: unknown): string {
  return typeof note === "string" && !isBlankNote(note) ? note : "";
}
