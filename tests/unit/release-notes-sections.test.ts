/**
 * The Updates page lists a release's notes in the changelog's sections and order
 * (task #1264). Releases published before that carry other headings, so the
 * parser has to read both, or every earlier release on the page reads as one
 * unlabeled lump.
 */
import { describe, expect, it } from 'vitest';
import { parseReleaseSections, releaseSectionCounts, sectionKeyForHeading } from '../../src/renderer/components/updates/release-notes-sections';

describe('parseReleaseSections', () => {
  it('reads the headings published releases carry today', () => {
    const sections = parseReleaseSections([
      '## Breaking Changes',
      '',
      '- The Repository folder source is removed. ([#965](https://example.test/965))',
      '',
      "## What's New",
      '',
      '- A rail on the left.',
      '- Stay awake.',
      '',
      '## Bug Fixes',
      '',
      '- The Changes panel updates again.',
    ].join('\n'));
    expect(sections.map((section) => [section.key, section.items.length])).toEqual([
      ['breaking', 1],
      ['features', 2],
      ['fixes', 1],
    ]);
    expect(sections[0].items[0]).toBe('The Repository folder source is removed. ([#965](https://example.test/965))');
  });

  it('puts the changelog headings in the changelog order, whatever order they were written in', () => {
    const sections = parseReleaseSections('## Other\n- Docs.\n## Fixes\n- A fix.\n## Features\n- A feature.\n## Breaking changes\n- A break.');
    expect(sections.map((section) => section.key)).toEqual(['breaking', 'features', 'fixes', 'other']);
  });

  it('keeps an unknown heading with its own title after the four, and drops empty sections', () => {
    const sections = parseReleaseSections('## Security\n- A patch.\n## Features\n- A feature.\n## Fixes\n');
    expect(sections.map((section) => [section.key, section.title])).toEqual([
      ['features', 'Features'],
      ['unknown', 'Security'],
    ]);
  });

  it('joins a wrapped item line to the item above it and keeps a paragraph as its own item', () => {
    const sections = parseReleaseSections('## Fixes\n- First line\n  goes on here.\nA paragraph.');
    expect(sections[0].items).toEqual(['First line goes on here.', 'A paragraph.']);
  });

  it('gives notes with no heading one unlabeled section', () => {
    const sections = parseReleaseSections('- One\n- Two');
    expect(sections).toEqual([{ key: 'unknown', title: '', items: ['One', 'Two'] }]);
  });

  it('keeps a title that ends in # and strips a closing hash run after a space', () => {
    const sections = parseReleaseSections('## C#\n- One\n## Fixes ##\n- Two');
    expect(sections.map((section) => [section.key, section.title])).toEqual([
      ['fixes', 'Fixes'],
      ['unknown', 'C#'],
    ]);
  });

  it('strips a comment that removing an inner comment rebuilds', () => {
    const sections = parseReleaseSections('## Fixes\n- A fix.\n<!<!-- a -->-- b -->\n- Another.');
    expect(sections).toEqual([{ key: 'fixes', title: 'Fixes', items: ['A fix.', 'Another.'] }]);
  });

  it('drops an unclosed comment that opens a line and everything after it', () => {
    const sections = parseReleaseSections('## Fixes\n- A fix.\n<!-- draft notes\n## Features\n- Hidden.');
    expect(sections).toEqual([{ key: 'fixes', title: 'Fixes', items: ['A fix.'] }]);
  });

  it('drops an unclosed comment that opens a line indented up to three spaces', () => {
    const sections = parseReleaseSections('## Fixes\n- A fix.\n   <!-- draft notes\n## Features\n- Hidden.');
    expect(sections).toEqual([{ key: 'fixes', title: 'Fixes', items: ['A fix.'] }]);
  });

  it('drops only the opener of an unclosed comment inside a line, keeping the notes after it', () => {
    const sections = parseReleaseSections('## Fixes\n- Fixed a stray `<!--` in notes.\n- Odd <!<!---- token.\n## Features\n- A feature.');
    expect(sections).toEqual([
      { key: 'features', title: 'Features', items: ['A feature.'] },
      { key: 'fixes', title: 'Fixes', items: ['Fixed a stray `` in notes.', 'Odd  token.'] },
    ]);
  });

  it('keeps the text around a closed comment and after a stray closer', () => {
    const sections = parseReleaseSections('## Fixes\n- A <!-- note --> fix.\n<!-- hidden -->\n- B --> still here.');
    expect(sections).toEqual([{ key: 'fixes', title: 'Fixes', items: ['A  fix.', 'B --> still here.'] }]);
  });

  it('counts each section for a collapsed release row', () => {
    const counts = releaseSectionCounts(parseReleaseSections("## What's New\n- a\n- b\n## Bug Fixes\n- c"));
    expect(counts).toEqual({ features: 2, fixes: 1 });
  });
});

describe('sectionKeyForHeading', () => {
  it('matches case and a curly apostrophe', () => {
    expect(sectionKeyForHeading('WHAT’S NEW')).toBe('features');
    expect(sectionKeyForHeading('bug fixes')).toBe('fixes');
    expect(sectionKeyForHeading('Notes')).toBe('unknown');
  });
});
