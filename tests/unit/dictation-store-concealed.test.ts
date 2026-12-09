/**
 * #1401. A mouse push-to-talk press holds its chip back for the tap window, so a
 * back tap never flashes it. What a user loses if these go: an error or a busy
 * refusal raised inside that window would stay hidden, or a hold that outlasted
 * it would never show its chip.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { useDictationStore } from '../../src/renderer/stores/dictation-store';

const TERMINAL = { sessionId: 'session-1', kind: 'terminal' as const };

beforeEach(() => {
  useDictationStore.getState().reset();
});

describe('dictation chip concealed for the tap window', () => {
  it('a press inside the window starts concealed, and reveal shows it', () => {
    useDictationStore.getState().beginRecording('dictation-1', { ...TERMINAL, concealed: true });
    expect(useDictationStore.getState().concealed).toBe(true);

    useDictationStore.getState().reveal();

    expect(useDictationStore.getState().concealed).toBe(false);
    expect(useDictationStore.getState().status).toBe('recording');
  });

  it('a start that lands after the window, or from a key, shows at once', () => {
    useDictationStore.getState().beginRecording('dictation-1', TERMINAL);
    expect(useDictationStore.getState().concealed).toBe(false);
  });

  it('an error inside the window is shown, not held back', () => {
    useDictationStore.getState().beginRecording('dictation-1', { ...TERMINAL, concealed: true });

    useDictationStore.getState().setError('No microphone is available.');

    expect(useDictationStore.getState().concealed).toBe(false);
    expect(useDictationStore.getState().status).toBe('error');
  });

  it('a busy refusal inside the window is shown, not held back', () => {
    useDictationStore.getState().beginRecording('dictation-1', { ...TERMINAL, concealed: true });

    useDictationStore.getState().setBusy('session-1');

    expect(useDictationStore.getState().concealed).toBe(false);
  });

  it('finalizing and reset both clear it, so no later state starts hidden', () => {
    useDictationStore.getState().beginRecording('dictation-1', { ...TERMINAL, concealed: true });
    useDictationStore.getState().setFinalizing();
    expect(useDictationStore.getState().concealed).toBe(false);

    useDictationStore.getState().beginRecording('dictation-2', { ...TERMINAL, concealed: true });
    useDictationStore.getState().reset();
    expect(useDictationStore.getState().concealed).toBe(false);
  });
});
