import { CircleDollarSign, Hash } from 'lucide-react';
import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { useLingui } from '@lingui/react/macro';
import type { UsageMetricMode } from '../../stores/usage-dashboard-store';

interface StatsMetricToggleProps {
  metric: UsageMetricMode;
  onChange: (metric: UsageMetricMode) => void;
}

const METRIC_TOGGLE_OPTIONS: ReadonlyArray<{ value: UsageMetricMode; label: MessageDescriptor; Icon: typeof CircleDollarSign }> = [
  { value: 'cost', label: msg`Cost`, Icon: CircleDollarSign },
  { value: 'tokens', label: msg`Tokens`, Icon: Hash },
];

/**
 * The dashboard's PRIMARY lens: every chart re-keys between dollars and
 * tokens. It lives in the title row beside the scope picker (the two "what am
 * I looking at" controls) as a prominent accent segmented toggle, not among
 * the quieter time filters on the row below.
 */
export function StatsMetricToggle({ metric, onChange }: StatsMetricToggleProps) {
  const { t, i18n } = useLingui();
  return (
    <div
      className="flex items-center gap-0.5 rounded-full border border-edge bg-surface/60 p-0.5"
      role="group"
      aria-label={t`Chart metric`}
      data-testid="stats-metric-group"
    >
      {METRIC_TOGGLE_OPTIONS.map(({ value, label, Icon }) => (
        <button
          key={value}
          type="button"
          onClick={() => onChange(value)}
          className={`flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-semibold cursor-pointer transition-colors ${
            metric === value
              ? 'bg-accent/20 text-fg shadow-sm'
              : 'text-fg-muted hover:text-fg hover:bg-surface-hover/40'
          }`}
          aria-pressed={metric === value}
        >
          <Icon size={14} className={metric === value ? 'text-accent' : ''} aria-hidden />
          {i18n._(label)}
        </button>
      ))}
    </div>
  );
}

/**
 * The switch's place while no range has been read, so whether there is a cost
 * is not known yet: a bar the switch's own size, pulsing. The size comes from
 * the switch's words laid out and not drawn, so it is right in every language
 * and nothing beside it moves when the switch takes its place.
 */
export function StatsMetricTogglePlaceholder() {
  const { i18n } = useLingui();
  return (
    <div className="relative" aria-busy="true" data-testid="stats-metric-loading">
      <div className="invisible flex items-center gap-0.5 border border-transparent p-0.5" aria-hidden>
        {METRIC_TOGGLE_OPTIONS.map(({ value, label, Icon }) => (
          <span key={value} className="flex items-center gap-1.5 px-3 py-1 text-xs font-semibold">
            <Icon size={14} aria-hidden />
            {i18n._(label)}
          </span>
        ))}
      </div>
      <div className="absolute inset-0 rounded-full bg-surface-hover animate-pulse" />
    </div>
  );
}
