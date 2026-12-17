/**
 * The artifacts the web demo serves are saves an agent made in a recording (#1370), read back by
 * scripts/lib/demo-mcp-capture.mjs and never written by hand (.claude/rules/web-demo-parity.md).
 * This guards what the build and the artifacts-canvas scene take on trust: every recorded
 * artifact is whole, belongs to a scene-only row whose card lists it as the desktop would, is
 * seeded by a scene, was saved before the frame's clock, and draws as a still with nothing
 * off its origin. A board that animates or fetches from another site breaks the poster gate and
 * the zero off-origin request check in a way only a release would show.
 */
import { describe, expect, it } from 'vitest';
import { DEMO_SCENE_TASKS, DEMO_SUBSCRIPTIONS_ARTIFACT, artifactAsOfVersion } from '../captures/helpers/demo-dataset';
import { DEMO_FRAME_CLOCK_MS, SCENES } from '../captures/scenes';
import { bakeBoardHtml, loadDemoArtifacts, servedSegments } from '../captures/helpers/demo-artifacts';
import { summarizeLocalArtifact } from '../../src/shared/artifacts/local-artifacts';
import { beforeBodyEnd, boardHeightReporter } from '../../src/artifact-viewer/board-height-reporter';
import type { LocalArtifact } from '../../src/shared/types';

const recorded = loadDemoArtifacts();

interface CanvasBoard { file: string }

/** The scenes' artifact seeds, by task id. */
function seededArtifacts(): Array<{ scene: string; taskId: string; artifacts: LocalArtifact[] }> {
  return Object.values(SCENES).flatMap((scene) => {
    const seed = scene.seeds?.__mockLocalArtifacts as Record<string, LocalArtifact[]> | undefined;
    return seed ? Object.entries(seed).map(([taskId, artifacts]) => ({ scene: scene.name, taskId, artifacts })) : [];
  });
}

/** Every timestamp a record holds, as milliseconds. */
function timesOf(artifact: LocalArtifact): number[] {
  return [artifact.createdAt, artifact.updatedAt, ...artifact.versions.map((version) => version.savedAt)].map((time) => Date.parse(time));
}

describe('recorded demo artifacts', () => {
  it('has the recording the artifacts-canvas scene shows', () => {
    // Vacuity guard: every check below loops over what loadDemoArtifacts found.
    expect(Object.keys(recorded)).toContain(DEMO_SUBSCRIPTIONS_ARTIFACT.id);
    expect(recorded[DEMO_SUBSCRIPTIONS_ARTIFACT.id].artifact).toEqual(DEMO_SUBSCRIPTIONS_ARTIFACT);
  });

  it('keeps every version whole: its folder, its canvas.json and every board that lists', () => {
    for (const { artifact, folders } of Object.values(recorded)) {
      expect(artifact.versions.length, `${artifact.id} has no version`).toBeGreaterThan(0);
      expect(Object.keys(servedSegments(artifact)).sort(), `${artifact.id}'s folders are not its versions`).toEqual(Object.keys(folders).sort());
      for (const version of artifact.versions) {
        const files = folders[`v${version.number}`] ?? [];
        const paths = files.map((file) => file.relativePath);
        if (artifact.kind !== 'canvas') continue;
        const canvasFile = files.find((file) => file.relativePath === 'canvas.json');
        expect(canvasFile, `${artifact.id} v${version.number} has no canvas.json`).toBeDefined();
        const boards = (JSON.parse(canvasFile?.bytes.toString('utf8') ?? '{}') as { boards?: CanvasBoard[] }).boards ?? [];
        expect(boards.length, `${artifact.id} v${version.number} lists no board`).toBeGreaterThan(0);
        for (const board of boards) expect(paths, `${artifact.id} v${version.number} lists a board it does not hold`).toContain(board.file);
      }
    }
  });

  it('belongs to a scene-only row whose card lists it, and a scene seeds it', () => {
    const seeds = seededArtifacts();
    for (const { artifact } of Object.values(recorded)) {
      const row = DEMO_SCENE_TASKS.find((task) => task.id === artifact.taskId);
      expect(row, `${artifact.id} belongs to ${artifact.taskId}, which is no scene-only row`).toBeDefined();
      // The card's chip reads the task's index, which main builds from the record the same way.
      expect(row?.local_artifacts, `${artifact.taskId}'s card does not list ${artifact.id}`).toContainEqual(summarizeLocalArtifact(artifact));
      const seededBy = seeds.filter((seed) => seed.taskId === artifact.taskId && seed.artifacts.some((candidate) => candidate.id === artifact.id));
      expect(seededBy.length, `no scene seeds ${artifact.id}`).toBeGreaterThan(0);
      // A scene that shows an earlier version seeds the record as it stood then, which the
      // recording holds whole: its versions up to that one, nothing written by hand.
      const asOfEach = artifact.versions.map((version) => artifactAsOfVersion(artifact, version.number));
      for (const seed of seededBy) {
        const seeded = seed.artifacts.find((candidate) => candidate.id === artifact.id);
        expect(seeded, `${seed.scene} lost ${artifact.id} from its seed`).toBeDefined();
        if (!seeded) continue;
        expect(asOfEach, `${seed.scene} seeds another ${artifact.id} than the recording as of one of its versions`).toContainEqual(seeded);
        // The card lists what the view opens: a scene on an earlier record patches the row's index to it.
        const patched = SCENES[seed.scene].tasks?.find((task) => task.id === artifact.taskId)?.local_artifacts;
        const cardLists = patched ?? row?.local_artifacts;
        expect(cardLists, `${seed.scene}'s card lists another ${artifact.id} than the one it seeds`).toContainEqual(summarizeLocalArtifact(seeded));
      }
      expect(asOfEach.at(-1), 'the record as of its newest version is the recording').toEqual(artifact);
    }
    for (const seed of seeds) {
      for (const artifact of seed.artifacts) expect(recorded[artifact.id], `${seed.scene} seeds ${artifact.id}, which no recording saved`).toBeDefined();
    }
  });

  it('was saved before the instant every frame opens at, so its age reads as a moment ago', () => {
    for (const { artifact } of Object.values(recorded)) {
      for (const time of timesOf(artifact)) {
        expect(Number.isFinite(time), `${artifact.id} holds a time that does not parse`).toBe(true);
        expect(time, `${artifact.id} was saved after the frame's clock; run the capture again`).toBeLessThan(DEMO_FRAME_CLOCK_MS);
        expect(DEMO_FRAME_CLOCK_MS - time, `${artifact.id} was saved more than a day before the frame's clock`).toBeLessThan(24 * 60 * 60_000);
      }
    }
  });

  it('draws as a still and names nothing off its origin', () => {
    let boards = 0;
    for (const { artifact, folders } of Object.values(recorded)) {
      for (const [folder, files] of Object.entries(folders)) {
        for (const file of files.filter((candidate) => /\.(?:html?|css|svg)$/i.test(candidate.relativePath))) {
          const where = `${artifact.id}/${folder}/${file.relativePath}`;
          const text = file.bytes.toString('utf8');
          boards += 1;
          expect(text, `${where} declares keyframes`).not.toMatch(/@keyframes/i);
          expect(text, `${where} declares an animation`).not.toMatch(/\banimation(?:-[a-z]+)?\s*:/i);
          expect(text, `${where} declares a transition`).not.toMatch(/\btransition(?:-[a-z]+)?\s*:/i);
          expect(text, `${where} references another origin`).not.toMatch(/(?:src|href)\s*=\s*["']?(?:https?:)?\/\//i);
          expect(text, `${where} loads a url from another origin`).not.toMatch(/url\(\s*["']?(?:https?:)?\/\//i);
          expect(text, `${where} imports from another origin`).not.toMatch(/@import\s+(?:url\()?\s*["']?(?:https?:)?\/\//i);
        }
      }
    }
    expect(boards, 'no recorded board was read').toBeGreaterThan(0);
  });

  it('serves each board as the agent wrote it, with only the faces and the height reporter added', () => {
    const faceStyle = '<style data-demo-faces>/* faces */</style>';
    const reporter = boardHeightReporter('*');
    let checked = 0;
    for (const { folders } of Object.values(recorded)) {
      for (const files of Object.values(folders)) {
        for (const file of files.filter((candidate) => /\.html?$/i.test(candidate.relativePath))) {
          const original = file.bytes.toString('utf8');
          const baked = bakeBoardHtml(original, faceStyle);
          checked += 1;
          expect(baked, `${file.relativePath} lost the height reporter`).toContain(reporter);
          expect(baked.indexOf(faceStyle), `${file.relativePath} carries its faces outside its head`).toBeLessThan(baked.search(/<\/head>/i));
          // Take the two additions back out and the agent's markup is all that is left.
          const headEnd = original.search(/<\/head>/i);
          const expected = beforeBodyEnd(`${original.slice(0, headEnd)}${faceStyle}${original.slice(headEnd)}`, reporter);
          expect(baked, `${file.relativePath} changed more of the agent's markup than the faces and the reporter`).toBe(expected);
        }
      }
    }
    expect(checked, 'no recorded board was baked').toBeGreaterThan(0);
  });
});
