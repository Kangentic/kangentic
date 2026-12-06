import { useMemo, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Eye, MousePointerClick, Shield } from 'lucide-react';
import { Trans, useLingui } from '@lingui/react/macro';
import { formatKeyFingerprint } from '@kangentic/protocol/roster/fingerprint';
import {
  MOBILE_CAPABILITY_VERBS,
  type MobileAccessLevel,
  type MobileCapabilityVerb,
  type MobilePairedDevice,
} from '../../../../shared/types';
import {
  MOBILE_CONTROL_VERBS,
  MOBILE_VIEW_VERBS,
  capabilitiesForLevel,
  levelForCapabilities,
} from '../../../../shared/mobile-permission-levels';
import { BaseDialog, DialogFooterActions } from '../../dialogs/BaseDialog';
import { SegmentedControl, type SegmentedControlOption } from '../../SegmentedControl';
import { Pill } from '../../Pill';
import { INPUT_CLASS, ToggleSwitch } from '../shared';
import { useMobileStore } from '../../../stores/mobile-store';
import { useToastStore } from '../../../stores/toast-store';
import { ipcFailureToastFields } from '../../../lib/ipc-error';
import {
  MOBILE_ACCESS_LEVEL_OPTIONS,
  MOBILE_PERMISSION_GROUP_LABELS,
  MOBILE_PERMISSION_LABELS,
} from './mobile-permission-labels';

/** The main process clamps a phone's name to this on the way into the signed roster. */
const DEVICE_NAME_MAX_LENGTH = 64;

/** A grant in the protocol's own verb order, so a saved set never depends on click order. */
function orderedGrant(verbs: ReadonlySet<MobileCapabilityVerb>): MobileCapabilityVerb[] {
  return MOBILE_CAPABILITY_VERBS.filter((verb) => verbs.has(verb));
}

function sameGrant(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  const rightSet = new Set(right);
  return left.every((verb) => rightSet.has(verb));
}

/**
 * The segmented View only / Full control / Custom choice, on a phone's tile and
 * in the Edit phone dialog. Options are memoized on `i18n`, since the control
 * keys its effects on their identity.
 */
export function PhoneAccessControl({ value, onChange, testId }: {
  value: MobileAccessLevel;
  onChange: (level: MobileAccessLevel) => void;
  testId: string;
}) {
  const { t, i18n } = useLingui();
  const options = useMemo<SegmentedControlOption<MobileAccessLevel>[]>(
    () => MOBILE_ACCESS_LEVEL_OPTIONS.map((option) => ({
      value: option.level,
      label: i18n._(option.label),
      tip: i18n._(option.tip),
      testId: `${testId}-${option.level}`,
    })),
    [i18n, testId],
  );
  return (
    <SegmentedControl
      options={options}
      value={value}
      onChange={onChange}
      quiet
      testId={testId}
      ariaLabel={t`Permissions`}
    />
  );
}

/**
 * A phone's name and permissions, edited as one draft. Opened from the pencil
 * on its tile, or from the tile's Custom segment, which opens it with Custom
 * lit. Nothing is written until Save; Cancel, Escape and the close button
 * discard the draft.
 */
export function EditPhoneDialog({ device, openedAsCustom, onClose }: {
  device: MobilePairedDevice;
  /** Opened from the Custom segment: Custom stays lit until a switch or preset moves. */
  openedAsCustom: boolean;
  onClose: () => void;
}) {
  const { t } = useLingui();
  const renameDevice = useMobileStore((state) => state.renameDevice);
  const setDeviceCapabilities = useMobileStore((state) => state.setDeviceCapabilities);

  const [nameDraft, setNameDraft] = useState(device.displayName);
  const [grantDraft, setGrantDraft] = useState<ReadonlySet<MobileCapabilityVerb>>(() => new Set(device.capabilities));
  const [customPinned, setCustomPinned] = useState(openedAsCustom);
  const [saving, setSaving] = useState(false);

  const litLevel: MobileAccessLevel = customPinned ? 'custom' : levelForCapabilities([...grantDraft]);

  const pickLevel = (level: MobileAccessLevel) => {
    if (level === 'custom') {
      setCustomPinned(true);
      return;
    }
    setCustomPinned(false);
    setGrantDraft(new Set(capabilitiesForLevel(level)));
  };

  const setVerbs = (verbs: readonly MobileCapabilityVerb[], allowed: boolean) => {
    setCustomPinned(false);
    setGrantDraft((previousGrant) => {
      const nextGrant = new Set(previousGrant);
      for (const verb of verbs) {
        if (allowed) nextGrant.add(verb);
        else nextGrant.delete(verb);
      }
      return nextGrant;
    });
  };

  const save = async () => {
    if (saving) return;
    setSaving(true);
    try {
      const trimmedName = nameDraft.trim();
      if (trimmedName && trimmedName !== device.displayName) {
        await renameDevice(device.deviceId, trimmedName);
      }
      const grant = orderedGrant(grantDraft);
      if (!sameGrant(grant, device.capabilities)) {
        await setDeviceCapabilities(device.deviceId, grant);
      }
      onClose();
    } catch (error) {
      // report-ok: main's IPC wrap reports a handler's rejection, and the toast shows the reason.
      useToastStore.getState().addToast({
        title: t`Couldn't save phone`,
        ...ipcFailureToastFields(error),
        variant: 'error',
      });
      setSaving(false);
    }
  };

  const fingerprint = formatKeyFingerprint(device.deviceId);

  // Portaled to the body, as WorkflowAgentPromptField's editor is: the Settings
  // drawer animates in with a transform, which makes it the containing block of
  // every `fixed` descendant. `data-settings-layer` tells the drawer a dialog of
  // its own is open, so the drawer leaves Escape to it.
  return createPortal(
    <div data-settings-layer>
      <BaseDialog
        onClose={onClose}
        title={t`Edit phone`}
        subtitle={<span className="font-mono">{fingerprint}</span>}
        icon={<Shield size={16} className="text-fg-muted" />}
        className="w-[440px] max-w-[90vw] max-h-[90vh]"
        bodyClassName="min-h-0 flex-1 overflow-y-auto flex flex-col gap-4"
        zIndex="z-[60]"
        testId="edit-phone-dialog"
        save={{ onSave: () => void save(), disabled: saving }}
        footer={
          <DialogFooterActions
            onCancel={onClose}
            onConfirm={() => void save()}
            confirmLabel={t`Save`}
            confirmDisabled={saving}
            cancelTestId="edit-phone-cancel"
            confirmTestId="edit-phone-save"
          />
        }
      >
        <label className="flex flex-col gap-1.5">
          <span className="text-sm text-fg-secondary"><Trans>Name</Trans></span>
          <input
            type="text"
            autoFocus
            maxLength={DEVICE_NAME_MAX_LENGTH}
            className={INPUT_CLASS}
            value={nameDraft}
            onChange={(event) => setNameDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                void save();
              }
            }}
            data-testid="edit-phone-name"
          />
        </label>

        <div className="flex items-center justify-between gap-3">
          <span className="text-sm text-fg-secondary"><Trans>Permissions</Trans></span>
          <PhoneAccessControl value={litLevel} onChange={pickLevel} testId="edit-phone-access" />
        </div>

        <PermissionSection
          group="view"
          icon={<Eye size={14} />}
          verbs={MOBILE_VIEW_VERBS}
          grant={grantDraft}
          onSetVerbs={setVerbs}
        />
        <PermissionSection
          group="control"
          icon={<MousePointerClick size={14} />}
          verbs={MOBILE_CONTROL_VERBS}
          grant={grantDraft}
          onSetVerbs={setVerbs}
        />
      </BaseDialog>
    </div>,
    document.body,
  );
}

/** One group's header band (name, count, scope, a switch for the whole group) over a switch per permission. */
function PermissionSection({ group, icon, verbs, grant, onSetVerbs }: {
  group: 'view' | 'control';
  icon: ReactNode;
  verbs: readonly MobileCapabilityVerb[];
  grant: ReadonlySet<MobileCapabilityVerb>;
  onSetVerbs: (verbs: readonly MobileCapabilityVerb[], allowed: boolean) => void;
}) {
  const { t, i18n } = useLingui();
  const groupLabel = MOBILE_PERMISSION_GROUP_LABELS[group];
  const groupName = i18n._(groupLabel.name);
  const allowedCount = verbs.filter((verb) => grant.has(verb)).length;
  const totalCount = verbs.length;
  const allAllowed = allowedCount === totalCount;
  return (
    <section className="rounded-md border border-edge" data-testid={`edit-phone-section-${group}`}>
      <div className="flex items-center gap-3 rounded-t-md bg-surface-hover/40 px-3 py-2">
        <span className="flex shrink-0 text-fg-muted">{icon}</span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="text-sm font-semibold text-fg">{groupName}</span>
            <Pill size="sm" className="bg-surface-hover/60 text-fg-faint tabular-nums" data-testid={`edit-phone-count-${group}`}>
              {allowedCount}/{totalCount}
            </Pill>
          </div>
          <p className="truncate text-xs text-fg-muted">{i18n._(groupLabel.scope)}</p>
        </div>
        <ToggleSwitch
          checked={allAllowed}
          onChange={(checked) => onSetVerbs(verbs, checked)}
          ariaLabel={t`All ${groupName} permissions`}
          testId={`edit-phone-section-toggle-${group}`}
        />
      </div>
      <ul className="divide-y divide-edge/60">
        {verbs.map((verb) => {
          const label = MOBILE_PERMISSION_LABELS[verb];
          const permissionName = i18n._(label.name);
          return (
            <li key={verb} className="flex items-center gap-3 px-3 py-2">
              <div className="min-w-0 flex-1">
                <p className="text-sm text-fg-secondary">{permissionName}</p>
                <p className="truncate text-xs text-fg-faint">{i18n._(label.description)}</p>
              </div>
              <ToggleSwitch
                checked={grant.has(verb)}
                onChange={(checked) => onSetVerbs([verb], checked)}
                ariaLabel={permissionName}
                testId={`edit-phone-permission-${verb}`}
              />
            </li>
          );
        })}
      </ul>
    </section>
  );
}
