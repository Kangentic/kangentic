/**
 * The Projects picker's row order and the line its trigger shows for the
 * selection. Both are pure and exported so the Workflows page and the Knowledge
 * Graph agree on them.
 */
import { describe, it, expect } from 'vitest';
import { orderProjects, scopeLabel, type ProjectsPickerItem } from '../../src/renderer/components/ProjectsPicker';

const item = (id: string, name: string, lastActivityMs?: number | null): ProjectsPickerItem => ({ id, name, lastActivityMs });

describe('orderProjects', () => {
  it('puts the open project first whatever its recency', () => {
    const ordered = orderProjects([item('a', 'Alpha', 900), item('b', 'Beta', 1), item('c', 'Gamma', 500)], 'b');

    expect(ordered.map((project) => project.id)).toEqual(['b', 'a', 'c']);
  });

  it('orders the rest by most recent work first', () => {
    const ordered = orderProjects([item('a', 'Alpha', 100), item('b', 'Beta', 900), item('c', 'Gamma', 500)], null);

    expect(ordered.map((project) => project.id)).toEqual(['b', 'c', 'a']);
  });

  it('breaks ties by name, and treats a missing activity as the oldest', () => {
    const ordered = orderProjects([item('z', 'Zulu', 50), item('n', 'None', null), item('a', 'Alpha', 50), item('u', 'Unset')], null);

    expect(ordered.map((project) => project.id)).toEqual(['a', 'z', 'n', 'u']);
  });

  it('does not reorder the list it was given', () => {
    const projects = [item('a', 'Alpha', 1), item('b', 'Beta', 2)];

    orderProjects(projects, null);

    expect(projects.map((project) => project.id)).toEqual(['a', 'b']);
  });
});

describe('scopeLabel', () => {
  const projects = [item('a', 'Alpha'), item('b', 'Beta'), item('c', 'Gamma')];

  it('names the project when one is selected', () => {
    expect(scopeLabel(['b'], projects)).toBe('Beta');
  });

  it('counts several projects', () => {
    expect(scopeLabel(['a', 'b'], projects)).toBe('2 projects');
  });

  it('says all projects when every selectable one is selected', () => {
    expect(scopeLabel(['a', 'b', 'c'], projects)).toBe('All projects');
  });

  it('does not say all projects for a single selectable project selected with others', () => {
    expect(scopeLabel(['a', 'b'], [item('a', 'Alpha')])).toBe('2 projects');
  });
});
