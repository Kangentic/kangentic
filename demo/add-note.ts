/**
 * The one field a choreography `addNote` presses Enter in: an Artifacts view mark's note. Enter
 * there puts the note on the unsent list and sends nothing (MarkNoteField.tsx), and a click on the
 * note's remove button takes it back. Its own module, as send-turn.ts is, so the player imports the
 * selector without pulling in the scene registry, and the registry test holds every `addNote` to
 * the same one.
 */
export const ADD_NOTE_FIELD = '[data-testid="artifact-mark-note-input"]';
