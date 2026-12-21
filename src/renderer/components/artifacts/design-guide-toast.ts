import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/runtime-macro';
import type { DesignGuideChangedEvent } from '../../../shared/types';
import { reportRendererFailure } from '../../utils/renderer-failure';
import { useConfigStore } from '../../stores/config-store';
import { useToastStore } from '../../stores/toast-store';
import { openArtifactsSettings } from './view/open-artifacts-agent-settings';

/** An agent changed the design guide (#1510): read it again, and say what changed. Only the main window hears it. */
export function receiveDesignGuideChanged({ summary }: DesignGuideChangedEvent): void {
  useConfigStore.getState().loadConfig().catch((error: unknown) => {
    reportRendererFailure('settings', 'load', error);
  });
  useToastStore.getState().addToast({
    title: i18n._(msg`Design guide updated`),
    message: summary,
    variant: 'info',
    onOpen: openArtifactsSettings,
  });
}
