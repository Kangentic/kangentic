/**
 * The message field's place when no agent can take a note (#1370 [48]): what is
 * missing, and the way to the setting that fixes it. The field's own shell, so
 * nothing moves when an agent starts.
 */
import { Trans } from '@lingui/react/macro';
import { Settings } from 'lucide-react';
import { openArtifactsAgentSettings } from './open-artifacts-agent-settings';
import { FLOAT_SURFACE_CLASS } from './floating-pill-classes';

export function ArtifactNoAgentRow() {
  return (
    <div
      className={`pointer-events-auto flex h-10 min-w-0 items-center gap-1.5 rounded-[20px] border border-transparent ${FLOAT_SURFACE_CLASS} pl-3.5 pr-[5px]`}
      data-testid="artifact-no-agent"
    >
      <span className="min-w-0 flex-1 truncate text-xs text-fg-tertiary"><Trans>Set up an agent to draw or send notes</Trans></span>
      <button
        type="button"
        onClick={openArtifactsAgentSettings}
        className="flex h-7 flex-shrink-0 items-center gap-1.5 rounded-full bg-accent-emphasis px-3 text-xs font-medium text-accent-on transition-colors hover:bg-accent"
        data-testid="artifact-choose-agent"
      >
        <Settings size={14} aria-hidden="true" />
        <Trans>Choose agent</Trans>
      </button>
    </div>
  );
}
