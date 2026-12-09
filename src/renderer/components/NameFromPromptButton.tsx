import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { LoaderCircle, Sparkles } from 'lucide-react';
import { useLingui } from '@lingui/react/macro';
import { namingAgentReady } from '../../shared/retrieval/answer-agent';
import { useConfigStore } from '../stores/config-store';
import { useProjectStore } from '../stores/project-store';
import { useToastStore } from '../stores/toast-store';
import { asSentence, ipcFailureToastFields } from '../lib/ipc-error';
import { tipLabel } from '../utils/tooltip';
import { Tooltip } from './Tooltip';

interface NameFromPromptButtonProps {
  /** Description (or other prompt text) used as the source for summarization. */
  description: string;
  /** Callback invoked with the suggested title when summarization succeeds. */
  onTitle: (title: string) => void;
}

/**
 * Returns true when the "Name from prompt" affordance should be visible: the
 * Automation agent can name tasks (`namingAgentReady`, the predicate main's
 * summarize handler refuses on), and `description` is non-empty. With no
 * Automation agent the button is hidden.
 *
 * Exposed separately from `<NameFromPromptButton>` so callers can size their
 * title input (e.g. add right padding) without duplicating the gating logic.
 */
export function useNameFromPromptAvailable(description: string): boolean {
  const agentList = useConfigStore((state) => state.agentList);
  const automationConfig = useConfigStore((state) => state.globalConfig.automation);

  const summarizeAvailable = useMemo(
    () => namingAgentReady(agentList, automationConfig, true),
    [agentList, automationConfig],
  );

  if (!summarizeAvailable) return false;
  if (description.trim().length === 0) return false;
  return true;
}

/**
 * Renders a square icon button (Sparkles) that asks the Automation agent for a
 * title via `agent.summarize` and pipes the result back through `onTitle`.
 * Returns `null` when the affordance is unavailable (see useNameFromPromptAvailable).
 *
 * Sized to sit alongside a title input in a horizontal flex row (NOT inside it):
 * the button is 32x32 and matches the input's vertical rhythm.
 */
export function NameFromPromptButton({ description, onTitle }: NameFromPromptButtonProps): ReactElement | null {
  const { t } = useLingui();
  const available = useNameFromPromptAvailable(description);
  const [isPending, setIsPending] = useState(false);
  // Track unmount via ref so a late-arriving summarize result doesn't call setState
  // on an unmounted component or invoke onTitle on a dialog the user already closed.
  // We set the flag inside the effect (not just on initial render) because React
  // StrictMode in development synthetically remounts components, and a ref-init
  // value alone would be left false after the synthetic cleanup.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const handleClick = useCallback(async () => {
    const promptText = description.trim();
    if (!promptText || isPending) return;
    setIsPending(true);
    try {
      const result = await window.electronAPI.agent.summarize({
        prompt: promptText,
        projectId: useProjectStore.getState().currentProject?.id ?? null,
      });
      if (!mountedRef.current) return;
      if (result.ok) {
        onTitle(result.title);
      } else {
        useToastStore.getState().addToast({
          title: t`Couldn't generate title`,
          message: asSentence(result.reason),
          variant: 'warning',
        });
      }
    } catch (error) {
      // report-ok: main's IPC wrap reports a handler's rejection, and the toast shows the reason.
      if (!mountedRef.current) return;
      useToastStore.getState().addToast({
        title: t`Couldn't generate title`,
        ...ipcFailureToastFields(error, String(error)),
        variant: 'error',
      });
    } finally {
      if (mountedRef.current) setIsPending(false);
    }
  }, [description, isPending, onTitle, t]);

  if (!available) return null;

  return (
    <Tooltip
      label={tipLabel({
        disabled: isPending,
        disabledReason: t`Generating a title`,
        tip: t`Generate a title from the description`,
      })}
    >
      <button
        type="button"
        onClick={handleClick}
        disabled={isPending}
        data-testid="name-from-prompt-button"
        aria-label={t`Generate a title from the description`}
        // `surface-control`, matching the title input beside it (see
        // FIELD_CONTROL_BASE in `Field.tsx` for why the token exists). Hover stays
        // border + text only: the fill can sit at or past `surface-hover`, so a bg
        // swap there would be invisible or inverted.
        className="flex-shrink-0 inline-flex items-center justify-center w-9 h-9 text-fg-muted hover:text-accent-fg bg-surface-control border border-edge-input hover:border-accent rounded transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
      >
        {isPending ? <LoaderCircle size={14} className="animate-spin" /> : <Sparkles size={14} />}
      </button>
    </Tooltip>
  );
}
