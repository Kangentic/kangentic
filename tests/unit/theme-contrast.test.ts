/**
 * Text/background contrast, checked against EVERY theme rather than the default.
 *
 * The bug this exists to prevent: a whole design pass was reasoned about using
 * the default zinc theme's token values, and the conclusions did not transfer.
 * `fg-muted` on `surface-hover` is 4.07:1 in zinc - marginal but arguable - and
 * 3.34:1 in forest, 3.58:1 in moon, 3.85:1 in ember. Each of the 10 themes
 * redefines BOTH the fg ramp and the surface ramp, so a ratio computed in one
 * says nothing about the others, and the failure is invisible unless you happen
 * to be running that theme.
 *
 * The rule it encodes: text a user must READ (a setting's title, its
 * description, a control's value) clears WCAG AA in every theme. Hint text that
 * is replaced by real content the moment the field is used (placeholders) is
 * exempt and listed explicitly, because it must stay dimmer than the value it
 * stands in for - if it matched, an empty field would be indistinguishable from
 * a filled one.
 *
 * It also guards SURFACE separation, for the same reason: the control fill
 * shipped at 1.09-1.22:1 against the dialog ground because it was only ever
 * eyeballed in the default theme, and an input that does not announce itself is
 * invisible in exactly the themes nobody has open.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const REPO_ROOT = path.resolve(__dirname, '../..');
const CSS = fs.readFileSync(path.join(REPO_ROOT, 'src/renderer/index.css'), 'utf-8');

const AA_NORMAL_TEXT = 4.5;

interface Theme {
  name: string;
  vars: Record<string, string>;
}

/** Every selector block that defines the `--kng-*` palette is one theme. */
function parseThemes(css: string): Theme[] {
  const themes: Theme[] = [];
  for (const block of css.matchAll(/(^|\})\s*([^{}]+?)\s*\{([^}]*--kng-[^}]*)\}/gms)) {
    const vars: Record<string, string> = {};
    for (const declaration of block[3].matchAll(/--kng-([a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{6})/g)) {
      vars[declaration[1]] = declaration[2];
    }
    // A theme block defines the full palette; partial blocks (a single
    // token override, an animation rule) are not themes.
    if (vars['fg'] && vars['surface-control'] && vars['surface-raised']) {
      // Selectors are multi-line with comments; the last line is the selector.
      const name = block[2].split('\n').map((line) => line.trim()).filter(Boolean).pop() ?? block[2];
      themes.push({ name, vars });
    }
  }
  return themes;
}

function channelLuminance(value: number): number {
  const srgb = value / 255;
  return srgb <= 0.04045 ? srgb / 12.92 : Math.pow((srgb + 0.055) / 1.055, 2.4);
}

function relativeLuminance(hex: string): number {
  return 0.2126 * channelLuminance(parseInt(hex.slice(1, 3), 16))
    + 0.7152 * channelLuminance(parseInt(hex.slice(3, 5), 16))
    + 0.0722 * channelLuminance(parseInt(hex.slice(5, 7), 16));
}

export function contrastRatio(foreground: string, background: string): number {
  const first = relativeLuminance(foreground);
  const second = relativeLuminance(background);
  const lighter = Math.max(first, second);
  const darker = Math.min(first, second);
  return (lighter + 0.05) / (darker + 0.05);
}

/**
 * The pairings the shared control surface actually produces. Keep this in step
 * with `SettingText.tsx`, `Field.tsx` (FIELD_CONTROL_BASE), and
 * `settings/shared.tsx` (INPUT_CLASS) when any of them changes a colour.
 */
const MUST_READ: { what: string; foreground: string; background: string }[] = [
  { what: 'setting title on a card', foreground: 'fg', background: 'surface-control' },
  { what: 'setting title on the panel', foreground: 'fg', background: 'surface-raised' },
  { what: 'setting description on a card', foreground: 'fg-tertiary', background: 'surface-control' },
  { what: 'setting description on the panel', foreground: 'fg-tertiary', background: 'surface-raised' },
  { what: 'control value', foreground: 'fg-tertiary', background: 'surface-control' },
  { what: 'group name in the left panel', foreground: 'fg', background: 'surface-group' },
];

/**
 * The grounds the control fill actually sits on, and the minimum separation
 * that still reads at a glance. `surface-raised` is the ground under BaseDialog,
 * the task-detail window, and the settings panel; `surface` is the
 * SegmentedControl 'control' track.
 *
 * Both floors sit ~0.03 below the tightest theme, which is the margin a
 * per-theme nudge needs before it fails. They are not the same KIND of number
 * though: `surface-raised` is the tuning target, so its 1.25 tracks the ~1.3:1
 * step the tokens are cut to (see FIELD_CONTROL_BASE in `Field.tsx`), while
 * separation from `surface` is only a side effect of that tuning and ranges
 * 1.21-1.55 across themes, so 1.17 is empirical rather than derived.
 *
 * There is deliberately NO floor against `surface-hover`: nothing grounds a
 * control on it (hover appears near the control fill only as transient hover
 * states and sub-50% tints), and the compressed themes' entire raised-to-hover
 * span is smaller than any visible step, so the control fill legitimately sits
 * at or past `surface-hover` in those themes.
 */
const CONTROL_SEPARATION_FLOORS: { ground: string; floor: number }[] = [
  { ground: 'surface-raised', floor: 1.25 },
  { ground: 'surface', floor: 1.17 },
];

describe('theme contrast (all themes, not just the default)', () => {
  const themes = parseThemes(CSS);

  it('parses every theme in index.css', () => {
    // Guards against the scan silently matching nothing and passing vacuously.
    // Pinned to the CSS's own declaration count rather than a fixed floor: a
    // theme the parser failed to match would still clear a floor, and would then
    // exempt itself from every assertion below without failing anything.
    const declaredControlFills = CSS.match(/--kng-surface-control\s*:/g) ?? [];
    expect(themes.length).toBe(declaredControlFills.length);
    expect(themes.some((theme) => theme.name.includes(':root'))).toBe(true);
  });

  it('keeps must-read text at or above WCAG AA in every theme', () => {
    const failures: string[] = [];
    for (const theme of themes) {
      for (const pairing of MUST_READ) {
        const foreground = theme.vars[pairing.foreground];
        const background = theme.vars[pairing.background];
        if (!foreground || !background) continue;
        const ratio = contrastRatio(foreground, background);
        if (ratio < AA_NORMAL_TEXT) {
          failures.push(
            `${theme.name}: ${pairing.what} (${pairing.foreground} on ${pairing.background}) = ${ratio.toFixed(2)}:1`,
          );
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it('gives every theme a left panel group row that stands apart from the panel', () => {
    for (const theme of themes) {
      const group = theme.vars['surface-group'];
      expect(group, `${theme.name} declares --kng-surface-group`).toBeDefined();
      expect(contrastRatio(group, theme.vars['surface-raised']), theme.name).toBeGreaterThan(1.03);
    }
  });

  it('keeps the control fill visibly separated from every ground it sits on', () => {
    const failures: string[] = [];
    for (const theme of themes) {
      const control = theme.vars['surface-control'];
      for (const { ground, floor } of CONTROL_SEPARATION_FLOORS) {
        const groundValue = theme.vars[ground];
        if (!control || !groundValue) continue;
        const ratio = contrastRatio(control, groundValue);
        if (ratio < floor) {
          failures.push(
            `${theme.name}: surface-control on ${ground} = ${ratio.toFixed(3)}:1 (floor ${floor}:1)`,
          );
        }
      }
    }
    expect(failures).toEqual([]);
  });

  it('keeps the Changes panel modified color readable on every ground it sits on', () => {
    // `--kng-modified` is declared once on :root and overridden for the light
    // themes by a shared-selector block, so no full theme block carries it and
    // the MUST_READ table cannot see it. Resolve it per theme the way the
    // cascade does. It shipped as Tailwind yellow, which is ~1.4:1 on every
    // light theme.
    const overrides = new Map<string, string>();
    let rootValue: string | undefined;
    for (const block of CSS.matchAll(/(^|\})\s*([^{}]+?)\s*\{([^}]*--kng-modified[^}]*)\}/gms)) {
      const value = /--kng-modified\s*:\s*(#[0-9a-fA-F]{6})/.exec(block[3])?.[1];
      if (!value) continue;
      for (const selector of block[2].split(',').map((part) => part.trim().split('\n').pop()?.trim() ?? '')) {
        if (selector.includes(':root')) rootValue = value;
        else overrides.set(selector, value);
      }
    }
    expect(rootValue, ':root declares --kng-modified').toBeDefined();
    expect(overrides.size, 'the light themes override --kng-modified').toBeGreaterThan(0);

    const mix = (foreground: string, background: string, weight: number): string => '#' + [1, 3, 5]
      .map((offset) => Math.round(
        parseInt(foreground.slice(offset, offset + 2), 16) * weight
        + parseInt(background.slice(offset, offset + 2), 16) * (1 - weight),
      ).toString(16).padStart(2, '0'))
      .join('');

    const failures: string[] = [];
    for (const theme of themes) {
      const modified = overrides.get(theme.name) ?? rootValue!;
      const surface = theme.vars['surface'];
      const raised = theme.vars['surface-raised'];
      const hover = theme.vars['surface-hover'];
      // The image view's info tile is `bg-surface-hover/50` over the pane, and
      // its size-delta pill is a further `bg-modified/15` tint on that tile.
      const tile = mix(hover, surface, 0.5);
      const grounds: Record<string, string> = {
        surface,
        'surface-raised': raised,
        'info tile': tile,
        'size pill': mix(modified, tile, 0.15),
      };
      for (const [groundName, ground] of Object.entries(grounds)) {
        const ratio = contrastRatio(modified, ground);
        if (ratio < AA_NORMAL_TEXT) failures.push(`${theme.name}: modified on ${groundName} = ${ratio.toFixed(2)}:1`);
      }
    }
    expect(failures).toEqual([]);
  });

  it('keeps every Tooltip text readable on its own ground in every theme', () => {
    // The label tip is inverted (`bg-fg` under `text-surface`), and its key chips and muted
    // second line are mixed from that same pair in index.css (`--color-tooltip-chip`,
    // `--color-tooltip-muted`), so they follow each theme without a token of their own. The rich tip
    // is the raised panel with `fg` body text, and its header icon, footer and secondary lines are
    // `--color-tooltip-rich-muted`, because plain `fg-muted` fell short there in the moon and forest
    // themes. The weights below are read from index.css, so a retune is checked as written.
    const mix = (first: string, second: string, weight: number): string => '#' + [1, 3, 5]
      .map((offset) => Math.round(
        parseInt(first.slice(offset, offset + 2), 16) * weight
        + parseInt(second.slice(offset, offset + 2), 16) * (1 - weight),
      ).toString(16).padStart(2, '0'))
      .join('');

    // `--color-<name>: color-mix(in srgb, var(--kng-<first>) <N>%, var(--kng-<second>))`
    const tipMix = (name: string): { first: string; weight: number; second: string } => {
      const match = new RegExp(`--color-${name}:\\s*color-mix\\(in srgb, var\\(--kng-([a-z-]+)\\) (\\d+)%, var\\(--kng-([a-z-]+)\\)\\)`).exec(CSS);
      if (!match) throw new Error(`index.css no longer declares --color-${name} as a two-token color-mix`);
      return { first: match[1], weight: Number(match[2]) / 100, second: match[3] };
    };
    const resolve = (theme: Theme, name: string): string => {
      const { first, weight, second } = tipMix(name);
      return mix(theme.vars[first], theme.vars[second], weight);
    };

    const failures: string[] = [];
    for (const theme of themes) {
      const { fg, surface } = theme.vars;
      const raised = theme.vars['surface-raised'];
      if (!fg || !surface || !raised) continue;
      const pairings: { what: string; foreground: string; background: string }[] = [
        { what: 'label text', foreground: surface, background: fg },
        { what: 'key chip text', foreground: surface, background: resolve(theme, 'tooltip-chip') },
        { what: 'label detail line', foreground: resolve(theme, 'tooltip-muted'), background: fg },
        { what: 'rich tip body', foreground: fg, background: raised },
        { what: 'rich tip footer and secondary lines', foreground: resolve(theme, 'tooltip-rich-muted'), background: raised },
      ];
      for (const pairing of pairings) {
        const ratio = contrastRatio(pairing.foreground, pairing.background);
        if (ratio < AA_NORMAL_TEXT) failures.push(`${theme.name}: ${pairing.what} = ${ratio.toFixed(2)}:1`);
      }
    }
    expect(failures).toEqual([]);
  });

  it('keeps a placeholder dimmer than the value it stands in for', () => {
    // Placeholders are deliberately exempt from AA (they are transient hints,
    // and the field's own label carries the same information), but they must
    // stay clearly below the value or an empty field reads as a filled one.
    for (const theme of themes) {
      const placeholder = theme.vars['fg-muted'];
      const value = theme.vars['fg-tertiary'];
      const background = theme.vars['surface-control'];
      if (!placeholder || !value || !background) continue;
      expect(
        contrastRatio(placeholder, background),
        `${theme.name}: placeholder should be dimmer than the value`,
      ).toBeLessThan(contrastRatio(value, background));
    }
  });
});
