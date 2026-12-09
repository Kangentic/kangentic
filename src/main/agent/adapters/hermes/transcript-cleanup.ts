import { filterNoiseLines, finalizeTranscript } from '../../handoff/transcript-cleanup';

const HERMES_NOISE = [
  /^\s*│.*│\s*$/,
  /^\s*hermes --resume (?:local-[a-f0-9]{16,64}|\d{8}_\d{6}_[a-f0-9]{6,8})(?:\s|$)/,
  /^\s*Session:\s+(?:local-[a-f0-9]{16,64}|\d{8}_\d{6}_[a-f0-9]{6,8})\s*$/,
];

export function cleanHermesTranscript(rawTranscript: string): string | null {
  return finalizeTranscript(filterNoiseLines(rawTranscript.split(/\r?\n/), HERMES_NOISE).join('\n'));
}
