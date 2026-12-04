/**
 * The edit form's unsaved issue-link edits (#1317), as the `TaskIssueLinkChanges`
 * Save sends (`TaskUpdateInput.issueLinkChanges`). Pure, so the form and its
 * tests share one shape.
 */

import type { TaskIssueLink, TaskIssueLinkChanges } from '../../../shared/types';

/** The links the form shows: the saved ones less any removed, then any added, each url once. */
export function previewIssueLinks(saved: readonly TaskIssueLink[], draft: TaskIssueLinkChanges): TaskIssueLink[] {
  const removed = new Set(draft.remove ?? []);
  const shown = saved.filter((link) => !removed.has(link.url));
  const seen = new Set(shown.map((link) => link.url));
  for (const link of draft.add ?? []) {
    if (seen.has(link.url)) continue;
    seen.add(link.url);
    shown.push(link);
  }
  return shown;
}

/**
 * Add a resolved link. Linking a saved link the draft had removed undoes the
 * removal; linking one already shown changes nothing.
 */
export function draftAddIssueLink(draft: TaskIssueLinkChanges, link: TaskIssueLink, saved: readonly TaskIssueLink[]): TaskIssueLinkChanges {
  const remove = draft.remove ?? [];
  if (saved.some((savedLink) => savedLink.url === link.url)) {
    if (!remove.includes(link.url)) return draft;
    return { ...draft, remove: remove.filter((url) => url !== link.url) };
  }
  if ((draft.add ?? []).some((added) => added.url === link.url)) return draft;
  return { ...draft, add: [...(draft.add ?? []), link] };
}

/** Take a link off: a saved one is recorded for removal, an unsaved one is dropped from the draft. */
export function draftRemoveIssueLink(draft: TaskIssueLinkChanges, url: string, saved: readonly TaskIssueLink[]): TaskIssueLinkChanges {
  const add = (draft.add ?? []).filter((link) => link.url !== url);
  const isSaved = saved.some((link) => link.url === url);
  const remove = isSaved && !(draft.remove ?? []).includes(url) ? [...(draft.remove ?? []), url] : (draft.remove ?? []);
  return { ...(add.length > 0 ? { add } : {}), ...(remove.length > 0 ? { remove } : {}) };
}

/** Whether a draft holds anything for Save to send. */
export function hasIssueLinkChanges(draft: TaskIssueLinkChanges): boolean {
  return (draft.add?.length ?? 0) > 0 || (draft.remove?.length ?? 0) > 0;
}
