/**
 * Every write to the owner's design guide changes (`artifacts.designGuideChanges`, #1510): an edit from
 * Settings > Artifacts, and a rule an agent adds through `kangentic_design_guide`. Both go through here,
 * read and written in one step, so an agent's rule and an open dialog never overwrite each other.
 */
import type { AppConfig, ConfigSetResult, DesignGuideChange, DesignGuideChangedEvent, DesignGuideEdit } from '../../shared/types';
import { IPC } from '../../shared/ipc-channels';
import { RefusalError } from '../../shared/error-reporting/refusal';
import { deepEqual } from '../../shared/config/object-utils';
import { DEFAULT_DESIGN_GUIDE_RULES } from '../../shared/artifacts/design-guide';
import { applyGuideChanges, guideChangesFromText, isStoredGuideChange, mergeGuideEdit, storedGuideChanges } from '../../shared/artifacts/design-guide-changes';
import { broadcast } from '../pop-out/window-broadcast';
import type { IpcContext } from '../ipc/ipc-context';

/** What a write needs of the app: the settings, and the window that hears about it. */
export type DesignGuideContext = Pick<IpcContext, 'configManager' | 'mainWindow'>;

/** The owner's changes as the settings hold them now. */
export function storedDesignGuideChanges(context: DesignGuideContext): DesignGuideChange[] {
  return storedGuideChanges(context.configManager.load().artifacts);
}

function save(context: DesignGuideContext, changes: DesignGuideChange[]): boolean {
  const artifacts: AppConfig['artifacts'] = { designGuideChanges: changes };
  const persisted = context.configManager.save({ artifacts });
  // An open pop-out reads its config again. The main window does not listen to this one.
  broadcast(context.mainWindow, IPC.CONFIG_CHANGED);
  return persisted;
}

function checkedEdit(raw: unknown): DesignGuideEdit {
  const edit = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  const { opened, changes } = edit;
  if (!Array.isArray(opened) || !Array.isArray(changes) || !opened.every(isStoredGuideChange) || !changes.every(isStoredGuideChange)) {
    throw new RefusalError('That is not an edit of the design guide.');
  }
  return { opened, changes };
}

/** The owner's Save, Undo or Reset. A rule an agent added since the guide was opened stays. */
export function saveEditedDesignGuide(context: DesignGuideContext, raw: unknown, now: Date = new Date()): ConfigSetResult {
  const { opened, changes } = checkedEdit(raw);
  const current = storedDesignGuideChanges(context);
  if (deepEqual(current, opened)) return { persisted: save(context, changes) };
  const rules = DEFAULT_DESIGN_GUIDE_RULES;
  const merged = mergeGuideEdit(applyGuideChanges(rules, current), applyGuideChanges(rules, opened), applyGuideChanges(rules, changes));
  return { persisted: save(context, guideChangesFromText(rules, merged, current, now.toISOString())) };
}

/**
 * An agent's change. `change` gets the changes as they are now and answers the new ones, with no wait in
 * between. The main window then reads them again and says what changed, and so does the window of the task
 * whose agent it was (`taskId`). False when the settings file could not be written: the change then holds
 * until the app closes.
 */
export function saveAgentGuideChange(
  context: DesignGuideContext,
  summary: string,
  change: (current: DesignGuideChange[]) => DesignGuideChange[],
  taskId?: string,
): boolean {
  const persisted = save(context, change(storedDesignGuideChanges(context)));
  const event: DesignGuideChangedEvent = taskId === undefined ? { summary } : { summary, taskId };
  broadcast(context.mainWindow, IPC.ARTIFACTS_DESIGN_GUIDE_CHANGED, event);
  return persisted;
}
