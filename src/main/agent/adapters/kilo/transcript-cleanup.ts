import { cleanOpenCodeTranscript } from '../opencode/transcript-cleanup';

/**
 * The Kilo CLI's TUI is OpenCode 1's under Kilo's name (7.8.40 is built on
 * OpenCode 1.18.26), so its scrollback cleans the same way for a handoff.
 */
export function cleanKiloTranscript(rawTranscript: string): string | null {
  return cleanOpenCodeTranscript(rawTranscript);
}
