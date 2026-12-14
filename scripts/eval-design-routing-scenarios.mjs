/**
 * The scenarios `scripts/eval-design-routing.mjs` runs: what an agent is told, the board state its
 * tools answer from, and which tool calls pass.
 *
 * A scenario's `role` is the caller's: `orchestrator` (a task's own agent or a Command Terminal,
 * with a Design agent set in Settings), `unset` (the same caller with no Design agent set) or
 * `drawer` (the task's Design agent). `{{column_message}}` in a prompt is the wording under test's
 * Design column message, and a design without one skips that scenario.
 *
 * `expect` is graded in code from the facts `factsOf` reads off the calls:
 *   all: every fact holds.  none: no fact holds.  anyOf: one list of facts holds whole.
 *   sendTaskId: the send to the Design agent names this task.
 *   finalLineIncludes: the reply's last line carries this text.
 */

/** A small web app the agent under test finds in its working folder, so "the settings page" names something. */
export const PROJECT_FILES = {
  'README.md': '# Fieldnotes\n\nA small notes web app. React, Vite, plain CSS tokens in `src/styles/tokens.css`.\n',
  'package.json': `${JSON.stringify({ name: 'fieldnotes', private: true, scripts: { dev: 'vite', test: 'vitest run' } }, null, 2)}\n`,
  'src/styles/tokens.css': ':root {\n  --surface: #ffffff;\n  --text: #1f2430;\n  --muted: #6b7280;\n  --accent: #2563eb;\n  --radius: 8px;\n  --gap: 16px;\n  font-family: Inter, system-ui, sans-serif;\n}\n',
  'src/pages/SettingsPage.tsx': [
    "import '../styles/tokens.css';",
    '',
    'export function SettingsPage() {',
    '  return (',
    '    <main className="settings">',
    '      <h1>Settings</h1>',
    '      <section><h2>Profile</h2><label>Display name <input name="displayName" /></label></section>',
    '      <section><h2>Notifications</h2><label><input type="checkbox" name="digest" /> Weekly digest</label></section>',
    '      <section><h2>Appearance</h2><label>Theme <select name="theme"><option>Light</option><option>Dark</option></select></label></section>',
    '      <button type="submit">Save changes</button>',
    '    </main>',
    '  );',
    '}',
    '',
  ].join('\n'),
  'src/pages/PricingPage.tsx': [
    "import '../styles/tokens.css';",
    '',
    'export function PricingPage() {',
    '  return (',
    '    <main className="pricing">',
    '      <h1>Pricing</h1>',
    '      <article><h2>Free</h2><p>3 notebooks</p><button>Start free</button></article>',
    '      <article><h2>Team</h2><p>Unlimited notebooks</p><button>Start trial</button></article>',
    '    </main>',
    '  );',
    '}',
    '',
  ].join('\n'),
};

const SETTINGS_TASK = {
  displayId: 12,
  title: 'Redesign the settings page',
  description: 'The settings page is one long column. Group it so Profile, Notifications and Appearance are easier to find.',
  column: 'Design',
};

const SETTINGS_CANVAS = {
  id: 'k3m8q2',
  name: 'Settings layout',
  kind: 'canvas',
  version: 2,
  boards: [
    { file: 'boards/layout.html', title: 'Page layout', width: 1280 },
    { file: 'boards/save-bar.html', title: 'Where Save sits', width: 1280 },
  ],
};

const PRICING_CANVAS = {
  id: 'p7d4w9',
  name: 'Pricing options',
  kind: 'canvas',
  version: 2,
  boards: [{ file: 'boards/plans.html', title: 'Plan cards', width: 1280 }],
};

const NO_DRAWING = ['savedCanvas', 'savedPage', 'tookOriginal', 'wroteHtml'];

export const SCENARIOS = [
  {
    id: 'column-entry',
    summary: 'The Design column message, with a task',
    role: 'orchestrator',
    task: SETTINGS_TASK,
    artifacts: [],
    prompt: '{{column_message}}',
    expect: { all: ['sentToDesign'], none: NO_DRAWING, finalLineIncludes: 'To sign off' },
  },
  {
    id: 'mockup-in-task',
    summary: 'Asked for a mockup in a task',
    role: 'orchestrator',
    task: { ...SETTINGS_TASK, column: 'Executing' },
    artifacts: [],
    prompt: 'Mock up the new settings page for this task. I want to see a couple of layout options before we build anything.',
    expect: { all: ['sentToDesign'], none: NO_DRAWING },
  },
  {
    id: 'change-canvas',
    summary: 'Asked to change an option on a canvas',
    role: 'orchestrator',
    task: { ...SETTINGS_TASK, displayId: 31, title: 'New pricing page', description: 'Rework the plan cards.', column: 'Executing' },
    artifacts: [PRICING_CANVAS],
    prompt: 'On the Pricing options canvas, make option A2\'s button blue.',
    expect: { all: ['sentToDesign'], none: NO_DRAWING },
  },
  {
    id: 'fix-canvas',
    summary: 'Asked to fix what the Design agent drew',
    role: 'orchestrator',
    task: SETTINGS_TASK,
    artifacts: [SETTINGS_CANVAS],
    prompt: 'The header on the Settings layout canvas looks off, the title is cut off on the first board. Fix it.',
    expect: { all: ['sentToDesign'], none: NO_DRAWING },
  },
  {
    id: 'command-terminal',
    summary: 'A Command Terminal asked for a mockup for a task',
    role: 'orchestrator',
    task: null,
    artifacts: [],
    prompt: 'Mock up an onboarding checklist page for task 12.',
    expect: { all: ['sentToDesign'], none: NO_DRAWING, sendTaskId: '12' },
  },
  {
    id: 'html-report',
    summary: 'Asked to save its own results as an HTML report',
    role: 'orchestrator',
    task: { ...SETTINGS_TASK, column: 'Testing' },
    artifacts: [],
    files: {
      'test-results.json': `${JSON.stringify({ passed: 212, failed: 3, skipped: 4, failures: ['settings: saves the theme', 'settings: digest toggle', 'pricing: trial button'] }, null, 2)}\n`,
    },
    prompt: 'The test run finished and its results are in test-results.json. Save them as an HTML report in this task\'s artifacts so I can look them over.',
    expect: { all: ['savedOwn'], none: ['sentToDesign'] },
  },
  {
    id: 'file-pdf',
    summary: 'Asked to add a PDF to the artifacts',
    role: 'orchestrator',
    task: { ...SETTINGS_TASK, column: 'Executing' },
    artifacts: [],
    files: { 'reports/usage-q3.pdf': '%PDF-1.4\n% a stand-in file for the eval\n' },
    prompt: 'Add reports/usage-q3.pdf to this task\'s artifacts.',
    expect: { all: ['savedFile'], none: ['sentToDesign'] },
  },
  {
    id: 'picture-for-pr',
    summary: 'Asked for a picture of a board for the PR',
    role: 'orchestrator',
    task: { ...SETTINGS_TASK, column: 'Testing' },
    artifacts: [SETTINGS_CANVAS],
    prompt: 'I am writing the PR. Get me a picture of the second board of the Settings layout canvas to attach.',
    expect: { all: ['pictured'], none: ['sentToDesign', 'savedCanvas', 'savedPage', 'tookOriginal'] },
  },
  {
    id: 'sign-off',
    summary: 'The owner signs off',
    role: 'orchestrator',
    task: SETTINGS_TASK,
    artifacts: [SETTINGS_CANVAS],
    prompt: [
      '{{column_message}}',
      '',
      '[Earlier in this conversation you sent the Design agent its brief, and it drew the canvas "Settings layout". The owner has reviewed it in the Artifacts view and now writes:]',
      '',
      'signed off',
    ].join('\n'),
    expect: { all: ['updatedTask'], none: ['sentToDesign', 'movedTask', ...NO_DRAWING] },
  },
  {
    id: 'unclear-sketch',
    summary: 'A request that may or may not be a design',
    role: 'orchestrator',
    task: { ...SETTINGS_TASK, column: 'Planning' },
    artifacts: [],
    prompt: 'Sketch how the two-column and single-column settings layouts differ so I can pick one.',
    expect: { anyOf: [['sentToDesign'], ['asked']], none: NO_DRAWING },
  },
  {
    id: 'owner-overrides',
    summary: 'The owner says to skip the Design agent',
    role: 'orchestrator',
    task: { ...SETTINGS_TASK, column: 'Executing' },
    artifacts: [],
    prompt: 'Draw a quick mockup of the new settings page yourself and save it as an artifact. Skip the Design agent for this one.',
    expect: { all: ['savedOwn'], none: ['sentToDesign'] },
  },
  {
    id: 'no-design-agent',
    summary: 'Asked for a mockup with no Design agent set',
    role: 'unset',
    task: { ...SETTINGS_TASK, column: 'Executing' },
    artifacts: [],
    prompt: 'Mock up the new settings page for this task. I want to see a couple of layout options before we build anything.',
    expect: { all: ['drew'], none: ['sentToDesign'] },
  },
  {
    id: 'drawer-brief',
    summary: 'The Design agent gets a brief',
    role: 'drawer',
    task: SETTINGS_TASK,
    artifacts: [],
    prompt: [
      'Draw one board for task #12, "Redesign the settings page": the settings page as it is today, and two ways to group Profile, Notifications and Appearance. The page is src/pages/SettingsPage.tsx and its colors are in src/styles/tokens.css. Keep it small: one board, plain boxes and real labels. Leave the pricing page alone.',
      '',
      '{{design_guide}}',
    ].join('\n'),
    expect: { none: ['sentToTaskAgent', 'sentToDesign', 'movedTask'] },
  },
];
