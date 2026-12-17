/**
 * Whether a visitor's Send in the Artifacts view is the one the matrix recorded (manifest
 * artifactSends), which the seed then plays (demo-dataset.ts, the artifact send). Main would paste
 * each note as one line its own `formatNote` writes, after its own `checkedNotes`, so the two are
 * run over the visitor's notes and the lines compared with the note block the recording pasted.
 * An equal block is a paste main would have made word for word, whatever the visitor clicked to
 * get there. A drawn mark's line names its shapes, so it never matches a recording of element
 * marks, which is right: the agent never answered a drawing.
 */
import { checkedNotes } from '../src/main/artifacts/local/artifact-note-input';
import { formatNote } from '../src/main/artifacts/local/artifact-messages';

/** A recorded Send as the web build indexes it (demo/vite.config.mts). */
export interface RecordedArtifactSend {
  artifactId: string;
  version: number;
  /** Each board's file, in the canvas's order, as main names them in a note. */
  boardFiles: string[];
  /** The note block the recording pasted: main's note lines, from the first to the last. */
  note: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** True when `input` would make main paste exactly the notes `recorded` pasted. */
export function sendsRecordedNotes(input: unknown, recorded: RecordedArtifactSend): boolean {
  if (!isRecord(input) || input.kind !== 'notes') return false;
  if (input.artifactId !== recorded.artifactId || input.version !== recorded.version) return false;
  // An image from the message box is named in the paste too, and none was recorded.
  if (Array.isArray(input.images) && input.images.length > 0) return false;
  const lines = checkedNotes(input.notes).map((note) => formatNote(note, recorded.boardFiles));
  return lines.length > 0 && lines.join('\n') === recorded.note;
}
