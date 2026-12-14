import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { sortableKeyboardCoordinates } from '@dnd-kit/sortable';
import type { Over } from '@dnd-kit/core';
import { DND_ACCESSIBILITY } from '../../src/renderer/utils/dnd-accessibility';
import { KEYBOARD_SENSOR_OPTIONS, POINTER_SENSOR_OPTIONS } from '../../src/renderer/utils/dnd-sensor-options';

// dnd-kit memoizes `useSensor` on the options object's identity. An inline literal is a
// new object on every render, so every render of a DndContext owner built new sensors,
// new activators and a new internal context, and every useSortable under it re-rendered
// past React.memo. On the board that was every card and column on every board reload
// (378 components, 25 to 29 ms in dev, for one agent's update to one task). See
// src/renderer/utils/dnd-sensor-options.ts.

const REPO_ROOT = path.resolve(__dirname, '../..');
const SCAN_DIR = path.join(REPO_ROOT, 'src', 'renderer');

function collectSourceFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...collectSourceFiles(fullPath));
    else if (/\.tsx?$/.test(entry.name)) files.push(fullPath);
  }
  return files;
}

describe("dnd-kit's screen-reader text is ours", () => {
  // dnd-kit's defaults are English and name a dragged item by its database id, so every language
  // heard them. They live in src/renderer/utils/dnd-accessibility.ts.
  it('every DndContext and useSortable takes the shared text', () => {
    const offenders: string[] = [];
    let contexts = 0;
    let sortables = 0;
    let sortableCalls = 0;
    for (const filePath of collectSourceFiles(SCAN_DIR)) {
      const source = fs.readFileSync(filePath, 'utf-8');
      const report = (index: number) => {
        offenders.push(`${path.relative(REPO_ROOT, filePath).replace(/\\/g, '/')}:${source.slice(0, index).split('\n').length}`);
      };
      // An element, not prose: the tag is followed by a prop or a line break.
      for (const match of source.matchAll(/<DndContext\s+[a-zA-Z]+=/g)) {
        contexts += 1;
        if (!source.slice(match.index, match.index + 400).includes('accessibility={DND_ACCESSIBILITY}')) report(match.index);
      }
      for (const match of source.matchAll(/= useSortable\(\{[^}]*/g)) {
        sortables += 1;
        if (!match[0].includes('attributes: SORTABLE_ATTRIBUTES')) report(match.index);
      }
      sortableCalls += [...source.matchAll(/\buseSortable\s*[(<]/g)].length;
    }
    // Eight of each when this was written; a scan that finds none has stopped matching.
    expect(contexts).toBeGreaterThanOrEqual(8);
    expect(sortables).toBeGreaterThanOrEqual(8);
    expect(sortables, 'Pass useSortable its options as an inline object, so this scan can read them.').toBe(sortableCalls);
    expect(
      offenders,
      `Pass DND_ACCESSIBILITY / SORTABLE_ATTRIBUTES (src/renderer/utils/dnd-accessibility.ts):\n${offenders.join('\n')}`,
    ).toEqual([]);
  });

  it('says the place in the list, and never an id', () => {
    const listed = { id: 'task-id', data: { current: { sortable: { index: 1, items: ['a', 'b', 'c'] } } } };
    const unlisted = { id: 'lane-id', data: { current: undefined } };
    const { announcements } = DND_ACCESSIBILITY;
    const asOver = (over: unknown) => ({ over: over as Over });
    expect(announcements.onDragOver(asOver(listed))).toBe('Draggable item was moved to position 2 of 3.');
    expect(announcements.onDragOver(asOver(unlisted))).toBe('Draggable item was moved over a drop area.');
    expect(announcements.onDragOver({ over: null })).toBe('Draggable item is no longer over a drop area.');
    expect(announcements.onDragEnd(asOver(listed))).toBe('Draggable item was dropped at position 2 of 3.');
    expect(announcements.onDragEnd({ over: null })).toBe('Draggable item was dropped.');
  });
});

describe('dnd-kit sensor options are module constants', () => {
  it('no useSensor call passes an inline object or array literal', () => {
    const offenders: string[] = [];
    let sensorCalls = 0;
    for (const filePath of collectSourceFiles(SCAN_DIR)) {
      const source = fs.readFileSync(filePath, 'utf-8');
      for (const match of source.matchAll(/useSensor\(\s*\w+\s*(,\s*([\s\S]))?/g)) {
        sensorCalls += 1;
        const firstOptionCharacter = match[2];
        if (firstOptionCharacter === '{' || firstOptionCharacter === '[') {
          const line = source.slice(0, match.index).split('\n').length;
          offenders.push(`${path.relative(REPO_ROOT, filePath).replace(/\\/g, '/')}:${line}`);
        }
      }
    }
    // The renderer registers sensors at seven sites, most with two sensors; a scan that
    // finds none has stopped matching, not proven anything.
    expect(sensorCalls).toBeGreaterThanOrEqual(10);
    expect(
      offenders,
      'Pass a module constant (src/renderer/utils/dnd-sensor-options.ts), not an inline literal: ' +
        `an inline literal rebuilds the sensors on every render.\nOffenders:\n${offenders.join('\n')}`,
    ).toEqual([]);
  });

  it('the shared options keep the values the sites used', () => {
    expect(POINTER_SENSOR_OPTIONS).toEqual({ activationConstraint: { distance: 5 } });
    expect(KEYBOARD_SENSOR_OPTIONS.coordinateGetter).toBe(sortableKeyboardCoordinates);
  });
});
