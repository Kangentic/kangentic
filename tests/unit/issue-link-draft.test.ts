import { describe, it, expect } from 'vitest';
import {
  draftAddIssueLink,
  draftRemoveIssueLink,
  hasIssueLinkChanges,
  previewIssueLinks,
} from '../../src/renderer/components/issue-links/issue-link-draft';
import type { TaskIssueLink } from '../../src/shared/types';

function link(number: number): TaskIssueLink {
  return {
    url: `https://github.com/acme/web/issues/${number}`,
    tracker: 'github',
    issue_id: String(number),
    display_id: `#${number}`,
    repository: 'acme/web',
    title: null,
  };
}

describe('previewIssueLinks', () => {
  it('shows the saved links less the removed, then the added', () => {
    const shown = previewIssueLinks([link(1), link(2)], { remove: [link(1).url], add: [link(3)] });
    expect(shown.map((item) => item.display_id)).toEqual(['#2', '#3']);
  });

  it('shows each url once', () => {
    const shown = previewIssueLinks([link(1)], { add: [link(1), link(2), link(2)] });
    expect(shown.map((item) => item.display_id)).toEqual(['#1', '#2']);
  });

  it('shows the saved links for an empty draft', () => {
    expect(previewIssueLinks([link(1)], {})).toEqual([link(1)]);
  });
});

describe('draftAddIssueLink', () => {
  it('adds a new link to the draft', () => {
    expect(draftAddIssueLink({}, link(2), [link(1)])).toEqual({ add: [link(2)] });
  });

  it('does not add a link twice', () => {
    const draft = { add: [link(2)] };
    expect(draftAddIssueLink(draft, link(2), [])).toBe(draft);
  });

  it('changes nothing for a saved link that is already shown', () => {
    const draft = {};
    expect(draftAddIssueLink(draft, link(1), [link(1)])).toBe(draft);
  });

  it('undoes the removal of a saved link instead of adding it', () => {
    const next = draftAddIssueLink({ remove: [link(1).url, link(5).url] }, link(1), [link(1), link(5)]);
    expect(next).toEqual({ remove: [link(5).url] });
    expect(next.add).toBeUndefined();
  });
});

describe('an Azure DevOps work item under its project name and its GUID', () => {
  const workItem = (project: string): TaskIssueLink => ({
    url: `https://dev.azure.com/acme/${project}/_workitems/edit/42`,
    tracker: 'azuredevops', issue_id: '42', display_id: '#42', repository: `acme/${project}`, title: null,
  });
  const byName = workItem('web');
  const byGuid = workItem('11111111-2222-3333-4444-555555555555');

  it('is shown and drafted once', () => {
    const draft = { add: [byName] };
    expect(draftAddIssueLink(draft, byGuid, [])).toBe(draft);
    expect(previewIssueLinks([byName], { add: [byGuid] })).toEqual([byName]);
    const empty = {};
    expect(draftAddIssueLink(empty, byGuid, [byName])).toBe(empty);
  });

  it('linked again after a removal brings the saved link back', () => {
    expect(draftAddIssueLink({ remove: [byName.url] }, byGuid, [byName])).toEqual({ remove: [] });
  });

  it('brings back only the one pasted, on a task that saved both', () => {
    const removedBoth = { remove: [byName.url, byGuid.url] };
    expect(draftAddIssueLink(removedBoth, byGuid, [byName, byGuid])).toEqual({ remove: [byName.url] });
    const removedOne = { remove: [byGuid.url] };
    expect(draftAddIssueLink(removedOne, byGuid, [byName, byGuid])).toBe(removedOne);
  });
});

describe('draftRemoveIssueLink', () => {
  it('records a saved link for removal', () => {
    expect(draftRemoveIssueLink({}, link(1).url, [link(1)])).toEqual({ remove: [link(1).url] });
  });

  it('does not record a saved link twice', () => {
    expect(draftRemoveIssueLink({ remove: [link(1).url] }, link(1).url, [link(1)])).toEqual({ remove: [link(1).url] });
  });

  it('drops an unsaved link from the draft without recording a removal', () => {
    expect(draftRemoveIssueLink({ add: [link(2)] }, link(2).url, [link(1)])).toEqual({});
  });

  it('keeps the other adds and removals', () => {
    const next = draftRemoveIssueLink({ add: [link(2), link(3)], remove: [link(9).url] }, link(2).url, [link(1)]);
    expect(next).toEqual({ add: [link(3)], remove: [link(9).url] });
  });
});

describe('hasIssueLinkChanges', () => {
  it('is false for an empty draft and for empty lists', () => {
    expect(hasIssueLinkChanges({})).toBe(false);
    expect(hasIssueLinkChanges({ add: [], remove: [] })).toBe(false);
  });

  it('is true when it holds an add or a removal', () => {
    expect(hasIssueLinkChanges({ add: [link(1)] })).toBe(true);
    expect(hasIssueLinkChanges({ remove: [link(1).url] })).toBe(true);
  });

  it('is false after an add is taken back out', () => {
    const added = draftAddIssueLink({}, link(2), []);
    expect(hasIssueLinkChanges(draftRemoveIssueLink(added, link(2).url, []))).toBe(false);
  });
});
