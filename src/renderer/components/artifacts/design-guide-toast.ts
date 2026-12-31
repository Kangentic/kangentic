import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/runtime-macro';
import type { DesignGuideChangedEvent } from '../../../shared/types';
import { reportRendererFailure } from '../../utils/renderer-failure';
import { useConfigStore } from '../../stores/config-store';
import { useToastStore } from '../../stores/toast-store';
import { openArtifactsAgentSettings } from './view/open-artifacts-agent-settings';

/** An agent changed the design guide (#1510): read it again, and say what changed. The main window hears every change. */
export function receiveDesignGuideChanged(event: DesignGuideChangedEvent): void {
  useConfigStore.getState().loadConfig().catch((error: unknown) => {
    reportRendererFailure('settings', 'load', error);
  });
  showDesignGuideToast(event);
}

/** The toast alone, for a popped-out task. That window reads its config again on `config:changed`. */
export function showDesignGuideToast({ summary }: DesignGuideChangedEvent): void {
  useToastStore.getState().addToast({
    title: i18n._(msg`Design guide updated`),
    message: summary,
    variant: 'info',
    onOpen: openArtifactsAgentSettings,
  });
}
