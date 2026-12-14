import brandMarkSvg from '@kangentic/branding/assets/brandmark-mono-amber.svg?raw';
import brandMarkMonoSvg from '@kangentic/branding/assets/brandmark-mono.svg?raw';
import type { CSSProperties } from 'react';

/**
 * Inline (not `<img>`) so the disc inherits `currentColor` from the surrounding text token
 * while the amber slit stays fixed - a themed lockup that reads as one unit with the wordmark
 * on every theme. Deliberate exception to the "use lucide, no inline SVGs" rule: this consumes
 * a shipped brand asset that must theme-tint and cannot be a lucide glyph (precedent:
 * command-bar/CommandTerminalIcon.tsx). The `?raw` source is a trusted build-time package asset.
 *
 * `mono` draws the one-color cut, with the slit cut out of the disc instead of filled amber:
 * the mark of an artifact kept in a project (#1370), which sits in rows of one muted color
 * where an amber tip would be the only spot of color. The title bar keeps the amber one.
 */
export function BrandMark({ className = '', mono = false, style }: { className?: string; mono?: boolean; style?: CSSProperties }) {
  return (
    <span
      className={`inline-block [&>svg]:block [&>svg]:h-full [&>svg]:w-full ${className}`}
      style={style}
      aria-hidden="true"
      dangerouslySetInnerHTML={{ __html: mono ? brandMarkMonoSvg : brandMarkSvg }}
    />
  );
}
