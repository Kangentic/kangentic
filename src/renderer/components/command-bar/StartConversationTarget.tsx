import { useEffect, useRef } from 'react';
import { Trans } from '@lingui/react/macro';
import { ActivityMark } from '../ActivityMark';

/**
 * The terminal area while nothing runs: one target that starts a conversation.
 * Opening the panel starts nothing on its own, so the user picks this or an
 * Earlier row in the rail beside it.
 *
 * It takes focus as it appears, so Enter or Space right after the shortcut starts
 * one. A repeated keydown does nothing: Enter held on the button that opened the
 * panel would otherwise start a conversation nobody asked for.
 */
export function StartConversationTarget({ onStart }: { onStart: () => void }) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    buttonRef.current?.focus({ preventScroll: true });
  }, []);
  return (
    <div className="absolute inset-0 flex p-4">
      <button
        ref={buttonRef}
        type="button"
        onClick={onStart}
        onKeyDown={(event) => { if (event.repeat) event.preventDefault(); }}
        className="flex min-w-0 flex-1 cursor-pointer flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-accent/40 bg-[color-mix(in_srgb,var(--color-accent)_5%,var(--color-surface))] transition-colors hover:bg-[color-mix(in_srgb,var(--color-accent)_10%,var(--color-surface))]"
        data-testid="command-terminal-start-new"
      >
        <ActivityMark mark="terminal-idle" size={40} className="text-accent-fg" />
        <span className="text-lg font-semibold text-fg"><Trans>New conversation</Trans></span>
        <span className="whitespace-nowrap text-sm text-fg-muted"><Trans>Click here or press Enter to start</Trans></span>
      </button>
    </div>
  );
}
