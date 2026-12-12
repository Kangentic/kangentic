/** The tools that change a file, and the argument naming it. */
export const CLAUDE_FILE_CHANGE_TOOLS = [
  { tool: 'Edit', pathField: 'file_path' },
  { tool: 'Write', pathField: 'file_path' },
  { tool: 'MultiEdit', pathField: 'file_path' },
  { tool: 'NotebookEdit', pathField: 'notebook_path' },
];
