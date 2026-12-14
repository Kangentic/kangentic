/**
 * How a workflow task's route is chosen: from what each column is for. One text
 * for the in-app planner's first message (`DEFAULT_WORKFLOW_AGENT_PROMPT`) and
 * the MCP fields a task's own agent plans with (`skip` on
 * `kangentic_save_workflow` and `kangentic_add_workflow_task`), the way
 * `WAIT_DESCRIPTION` is one text for every tool that takes `wait`. Plain English
 * with no imports: the renderer loads the prompt for Settings' Reset to default.
 *
 * It names no column, since boards differ: the caller reads each board's own
 * purposes and decides.
 */
export const WORKFLOW_ROUTE_RULE = 'Choose each route from the columns\' purposes. A column whose purpose names the work it is for goes only on tasks doing that work: a small, well-understood fix skips a column that plans the work, and work nobody looks at skips one that draws a design. A column whose purpose says every task needs it stays in every route. A column only a person moves a card out of stops the task there until the user moves it, so put it only on tasks that need their sign-off. A column with no purpose that runs its own step or that every recent task went through stays in every route unless the user says otherwise; if you think one could be skipped, ask.';

/**
 * The rule as a tool's field gives it. A task's own agent is not handed the
 * columns, so it is told where to read them first.
 */
export const WORKFLOW_ROUTE_RULE_FOR_TOOLS = `Read each column's purpose with kangentic_list_columns (with project for a task on another board) and choose the route from it. ${WORKFLOW_ROUTE_RULE}`;
