/**
 * Box on a canvas board (#1370 [79]) picks the outermost elements a drag holds whole. Main runs
 * the pick script in the board's frame, and what it picks depends on layout, which only a real
 * browser has. So this runs the script main ships against a laid-out page, the way the board's
 * frame runs it. The IPC side and its checks are unit tested in board-pick.test.ts.
 */
import { test, expect } from '@playwright/test';
import { pickScript } from '../../src/main/artifacts/local/board-pick-script';

const PAGE = `
<style>
  body { margin: 0; font: 14px sans-serif; }
  .card { position: absolute; left: 20px; top: 20px; width: 300px; height: 200px; }
  .card h2 { margin: 0; position: absolute; left: 10px; top: 10px; width: 200px; height: 30px; }
  .card button { position: absolute; left: 10px; top: 150px; width: 100px; height: 30px; }
  footer { position: absolute; left: 20px; top: 400px; width: 300px; height: 60px; }
</style>
<section class="card"><h2>Pricing</h2><button>Buy now</button></section>
<footer>Contact</footer>`;

interface Picked { selector: string; text: string; rect: { x: number; y: number; width: number; height: number } }

test.describe.configure({ mode: 'parallel' });

test('a box names the outermost elements it holds whole, fitted around them', async ({ page }) => {
  await page.setContent(PAGE);
  await test.step('a box around the whole card picks the card, not its parts', async () => {
    const picked = await page.evaluate<Picked | null>(pickScript(10, 10, { width: 320, height: 220 }));
    expect(picked?.selector).toBe('section.card');
    expect(picked?.rect).toEqual({ x: 20, y: 20, width: 300, height: 200 });
  });
  await test.step('a box across part of the card picks the parts it holds, as one mark', async () => {
    const picked = await page.evaluate<Picked | null>(pickScript(25, 25, { width: 120, height: 180 }));
    expect(picked?.selector.split(', ')).toHaveLength(1);
    expect(picked?.text).toBe('Buy now');
    const both = await page.evaluate<Picked | null>(pickScript(25, 25, { width: 230, height: 180 }));
    expect(both?.text).toBe('Pricing; Buy now');
    expect(both?.rect).toEqual({ x: 30, y: 30, width: 200, height: 170 });
  });
  await test.step('a box that holds nothing whole picks nothing', async () => {
    expect(await page.evaluate(pickScript(300, 300, { width: 40, height: 40 }))).toBeNull();
  });
  await test.step('a point still names the element under it', async () => {
    const picked = await page.evaluate<Picked | null>(pickScript(50, 185, null));
    expect(picked?.text).toBe('Buy now');
  });
});
