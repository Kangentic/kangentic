import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/runtime-macro';
import type { BackgroundCallJob } from '../types';

/**
 * The background call jobs in the order the usage dashboard's history table
 * and the MCP usage line list them. The Background card ranks its jobs by the
 * selected metric instead (`rankBackgroundJobs`) and falls back to this order
 * only to break a tie.
 */
export const BACKGROUND_CALL_JOBS: readonly BackgroundCallJob[] = [
  'condition_check',
  'workflow_step',
  'task_summary',
  'task_title',
  'terminal_name',
  'git_draft',
];

/**
 * Each job as a plural noun, for a legend entry or a table row. Resolved where
 * they show: `translateText` on the stats page, `englishText` for an agent.
 */
export const BACKGROUND_CALL_JOB_LABELS: Record<BackgroundCallJob, MessageDescriptor> = {
  condition_check: msg`Condition checks`,
  workflow_step: msg`Workflow steps`,
  task_summary: msg`Task summaries`,
  task_title: msg`Task titles`,
  terminal_name: msg`Terminal names`,
  git_draft: msg`Git drafts`,
};

export function isBackgroundCallJob(value: string): value is BackgroundCallJob {
  return (BACKGROUND_CALL_JOBS as readonly string[]).includes(value);
}
