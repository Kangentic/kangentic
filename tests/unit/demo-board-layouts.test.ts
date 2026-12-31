/**
 * The sample install's two contoso-web boards exist to show that one project can hold two
 * different layouts. That is lost the day a column is renamed or recolored toward the other board,
 * and nothing else would fail: each board still draws and every scene still boots.
 */
import { describe, it, expect } from 'vitest';
import {
  BOARD_CONTOSO_BUGFIXES, BOARD_CONTOSO_FEATURES, DEMO_BOARDS_BY_PROJECT, DEMO_LANES_BY_PROJECT, DEMO_TASKS,
  PROJECT_CONTOSO, demoLaneId, demoLaneIds, demoLanesByBoard, demoMonitorTracksByLane,
} from '../../tests/captures/helpers/demo-dataset';
import { CORE_ICONS } from '../../src/renderer/utils/icon-registry';

function lanesOf(boardId: string) {
  const board = demoLanesByBoard(PROJECT_CONTOSO).find((candidate) => candidate.boardId === boardId);
  if (!board) throw new Error(`contoso-web has no columns on ${boardId}`);
  return board.lanes;
}

describe('the sample install\'s boards', () => {
  it('shares only To Do and Done between Features and Bugfixes', () => {
    const features = lanesOf(BOARD_CONTOSO_FEATURES);
    const bugfixes = lanesOf(BOARD_CONTOSO_BUGFIXES);
    for (const field of ['name', 'color', 'icon'] as const) {
      const onFeatures = new Set(features.map((lane) => lane[field]));
      const shared = bugfixes.filter((lane) => onFeatures.has(lane[field])).map((lane) => lane.name);
      expect(shared, `the columns whose ${field} is on both boards`).toEqual(['To Do', 'Done']);
    }
    expect(bugfixes.length, 'the boards differ in how many columns they have').not.toBe(features.length);
  });

  it('puts live cards in columns of every board it names', () => {
    for (const [projectId, boards] of Object.entries(DEMO_BOARDS_BY_PROJECT)) {
      expect(demoLanesByBoard(projectId).map((board) => board.boardId)).toEqual(boards.map((board) => board.id));
      for (const { boardId, lanes } of demoLanesByBoard(projectId)) {
        const slugs = new Set(lanes.map((lane) => lane.slug));
        const cards = DEMO_TASKS.filter((task) => task.projectId === projectId && !task.archivedDaysAgo && slugs.has(task.lane));
        expect(cards.length, `live cards on ${boardId}`).toBeGreaterThan(0);
      }
    }
  });

  // The Monitor's row track comes from this map, so a track built across both boards would draw a
  // bug passing through Features' columns.
  it('gives every column a Monitor track made of its own board\'s columns', () => {
    const tracks = demoMonitorTracksByLane();
    expect(Object.keys(tracks).sort()).toEqual(demoLaneIds().sort());

    for (const projectId of Object.keys(DEMO_LANES_BY_PROJECT)) {
      for (const { lanes } of demoLanesByBoard(projectId)) {
        const idOfRole = (role: string) => demoLaneId(projectId, lanes.find((lane) => lane.role === role)?.slug ?? '');
        const routeIds = lanes.filter((lane) => lane.role !== 'todo' && lane.role !== 'done').map((lane) => demoLaneId(projectId, lane.slug));
        expect(routeIds.length).toBeGreaterThan(0);

        for (const lane of lanes) {
          const columnId = demoLaneId(projectId, lane.slug);
          const track = tracks[columnId];
          expect(track.steps.map((step) => step.swimlaneId), columnId).toEqual(routeIds);
          expect([track.ends.todo?.swimlaneId, track.ends.done?.swimlaneId], columnId).toEqual([idOfRole('todo'), idOfRole('done')]);
          expect(track.place, columnId).toBe(lane.role === 'todo' || lane.role === 'done' ? lane.role : 'working');
          const current = track.steps.filter((step) => step.state === 'current').map((step) => step.swimlaneId);
          expect(current, columnId).toEqual(routeIds.includes(columnId) ? [columnId] : []);
        }
      }
    }
  });

  it('draws every column icon without loading the whole icon map', () => {
    const icons = new Set(Object.values(DEMO_LANES_BY_PROJECT).flatMap((lanes) => lanes.map((lane) => lane.icon)));
    expect([...icons].filter((icon) => !CORE_ICONS.has(icon))).toEqual([]);
  });
});
