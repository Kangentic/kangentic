/**
 * The canvas toolbar's remembered tool (#1370): what a window opens on, and what a press leaves on.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { nextArtifactTool, readArtifactTool, storeArtifactTool } from '../../src/renderer/components/artifacts/view/artifact-tool-choice';

function stubStorage(value: string | null): void {
  vi.stubGlobal('window', { localStorage: { getItem: () => value, setItem: vi.fn() } });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('readArtifactTool', () => {
  it('opens on Draw when nothing was chosen or the value is not a tool', () => {
    stubStorage(null);
    expect(readArtifactTool()).toBe('draw');
    stubStorage('lasso');
    expect(readArtifactTool()).toBe('draw');
  });

  it('opens on what the person left it on, neither included', () => {
    stubStorage('select');
    expect(readArtifactTool()).toBe('select');
    stubStorage('none');
    expect(readArtifactTool()).toBe('none');
  });

  it('opens a canvas left on the retired Box tool on Select', () => {
    stubStorage('box');
    expect(readArtifactTool()).toBe('select');
  });

  it('opens on Draw when the storage throws', () => {
    vi.stubGlobal('window', { localStorage: { getItem: () => { throw new Error('blocked'); } } });
    expect(readArtifactTool()).toBe('draw');
  });

  it('keeps a choice it is handed, and survives a storage that cannot', () => {
    const setItem = vi.fn();
    vi.stubGlobal('window', { localStorage: { setItem } });
    storeArtifactTool('select');
    expect(setItem).toHaveBeenCalledWith('kng-artifact-tool', 'select');
    vi.stubGlobal('window', { localStorage: { setItem: () => { throw new Error('full'); } } });
    expect(() => storeArtifactTool('draw')).not.toThrow();
  });
});

describe('nextArtifactTool', () => {
  it('turns a lit tool off and lets an unlit one take over', () => {
    expect(nextArtifactTool('draw', 'draw')).toBe('none');
    expect(nextArtifactTool('draw', 'select')).toBe('select');
    expect(nextArtifactTool('none', 'draw')).toBe('draw');
    expect(nextArtifactTool('select', 'select')).toBe('none');
  });
});
