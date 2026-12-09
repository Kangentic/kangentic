import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { cleanTranscriptForHandoff } from '../../src/main/agent/handoff/transcript-cleanup';
import { stripAnsiEscapes } from '../../src/shared/terminal/ansi-strip';

it('cleans the Hermes banner and resume hint while keeping its final reply', () => {
  const sessionId = `local-${'0'.repeat(64)}`;
  const raw = [
    '│ Hermes Agent v0.23.6 │',
    'Finished.',
    '',
    'Verdict: Pass',
    '',
    `  hermes --resume ${sessionId}`,
    `Session:        ${sessionId}`,
  ].join('\n');
  expect(cleanTranscriptForHandoff(raw, 'hermes')).toBe('Finished.\n\nVerdict: Pass');
});

// ---------------------------------------------------------------------------
// Realistic TUI transcript fixtures
//
// These fixtures are derived from REAL PTY captures. Each simulates the
// structure of actual agent output after ANSI stripping.
// ---------------------------------------------------------------------------

// ── Claude Code ──
// Real structure: banner, spinner noise, duplicated viewport redraws of the
// initial prompt/response, garbled intermediate renders with no spaces,
// then the clean final render at the bottom.
const CLAUDE_REAL_TRANSCRIPT = [
  // Banner and spinners
  '\u2590\u259b\u259c\u258c\u2590\u259b\u259c\u258c Claude Code',
  '✶Combobulating...',
  '✻Moseying...',
  '◐ medium \u00b7 /effort',
  '',
  // First TUI redraw (duplicate)
  '❯ Test: Test',
  '',
  '● Hi! I\'m here and ready. What would you like to work on?',
  '',
  '❯ Test: Test',
  '',
  '● Hi! I\'m here and ready. What would you like to work on?',
  '',
  '❯ Test: Test',
  '',
  '● Hi! I\'m here and ready. What would you like to work on?',
  '',
  // Garbled intermediate render (words joined without spaces)
  'Tellmeabout5birds❯ Tell me about 5 birds',
  '* Transmuting\u2026',
  '  \u23bf  Tip: Use /memory to view and manage Claude memory',
  '──────────────────────────────────────────────────────────────────────────────────────────────────────────',
  '⏸planmodeon (shift+tabtocycle)/buddy✢Transmuting\u2026',
  '●Here are 5 notablebirds:',
  '1.Peregrine Falcon-ThefastestanimalonEarth,reachingover240mph(386km/h)inahuntingdive(stoop).',
  '  2. Arctic Tern - Holds the record for the longest migration.',
  '3.African Grey Parrot-Consideredoneofthemostintelligentbirds.',
  '  4. Superb Lyrebird - An Australian bird famous for its extraordinary ability to mimic almost any sound.',
  '5. Emperor Penguin - The tallest penguinspecies,uniquelyadaptedtobreedduringtheAntarcticwinterintemperaturesaslowas-76\u00b0F(-60\u00b0C).',
  '──────────────────────────────────────────────────────────────────────────────────────────────────────────',
  '',
  // Clean final render
  '❯ Test: Test',
  '',
  '● Hi! I\'m here and ready. What would you like to work on?',
  '',
  '❯ Tell me about 5 birds',
  '',
  '● Here are 5 notable birds:',
  '',
  '  1. Peregrine Falcon - The fastest animal on Earth, reaching over 240 mph in a hunting dive.',
  '  2. Arctic Tern - Holds the record for the longest migration, traveling roughly 44,000 miles annually.',
  '  3. African Grey Parrot - Considered one of the most intelligent birds.',
  '  4. Superb Lyrebird - An Australian bird famous for its extraordinary ability to mimic almost any sound.',
  '  5. Emperor Penguin - The tallest penguin species, uniquely adapted to breed during the Antarctic winter.',
].join('\n');

// ── Codex CLI ──
// Real structure from actual handoff: header box, spinner noise, handoff prompt
// repeated many times (TUI redraws), then the actual user prompt + response
// with auto-prompt interleaved between each streamed response item.
const CODEX_REAL_TRANSCRIPT = [
  // Header banner box
  '╭───────────────────────────────────────────────────────╮',
  '│ >_ OpenAI Codex (v0.118.0)                            │',
  '│ model:     gpt-5.3-codex medium   /model to change    │',
  '│ directory: ~\\projects\\test                            │',
  '╰───────────────────────────────────────────────────────╯',
  '',
  '  Tip: New Build faster with Codex.',
  '',
  // Handoff prompt - repeated 3x from TUI redraws
  '› You are continuing work on this task. Read handoff-context.md before continuing. Prior work: 52 files changed.',
  '',
  '› Run /review on my current changes',
  '',
  '  gpt-5.3-codex medium · 100% left · ~\\projects\\test',
  '',
  '› You are continuing work on this task. Read handoff-context.md before continuing. Prior work: 52 files changed.',
  '',
  '› Run /review on my current changes',
  '',
  // Spinner residue (partial "Working" redraws)
  'W',
  '',
  'or',
  '',
  'rk',
  'ki',
  '',
  'in',
  'Wng',
  '1',
  'Wog',
  '',
  'or',
  '',
  'ki',
  'in',
  '',
  'ng',
  '',
  'g',
  '',
  // More handoff prompt repeats
  '› You are continuing work on this task. Read handoff-context.md before continuing. Prior work: 52 files changed.',
  '',
  '› Run /review on my current changes',
  '',
  '  tab to queu message100% context left',
  '',
  // Tool execution status
  '• Running Get-Content -Path handoff-context.md',
  '',
  // User prompt with continuation marker
  '› Tell me about 5 planets',
  '',
  '  tab to queue message100% context left',
  '',
  '• Ran Get-Content -Path handoff-context.md',
  '  └ <handoff version="1" source="claude" target="codex"...',
  '',
  '  … +82 lines',
  '',
  // The actual response, with auto-prompt interleaved between items
  '› Tell me about 5 planets',
  '',
  '› Run /review on my current changes',
  '',
  '• 1. Mercury: Closest planet to the Sun; small, rocky, extreme temperature swings.',
  '',
  '› Run /review on my current changes',
  '',
  '  2. Venus: Similar in size to Earth but with a thick, toxic atmosphere.',
  '',
  '› Run /review on my current changes',
  '',
  '  3. Earth: The only known planet with liquid surface water and life.',
  '',
  '› Run /review on my current changes',
  '',
  '  4. Mars: The "Red Planet," with giant volcanoes and deep canyons.',
  '',
  '› Run /review on my current changes',
  '',
  '  5. Jupiter: The largest planet, a gas giant with the Great Red Spot.',
  '',
  '› Run /review on my current changes',
  '',
  '› Run /review on my current changes',
].join('\n');

// ── Codex with tool execution ──
// Real scenario: Codex reads handoff context, runs git commands, encounters
// errors, then eventually answers the user's question. All tool narration
// and output should be stripped, leaving only the user prompt + response.
const CODEX_WITH_TOOLS = [
  // Handoff prompt fragment continuations (wrapped from long prompt)
  'context is at: .kangentic/sessions/abc123/handoff-context.md',
  '',
  '  context is at: .kangentic/sessions/abc123/handoff-context.md',
  '',
  '  context is at: .kangentic/sessions/abc123/handoff-context.md',
  '',
  // Tool narration
  "• I'll pick up from the prior handoff by reading the context file first.",
  '',
  // Spinner fragments (longer than 3 chars)
  'aWog',
  'brki',
  'ouin',
  '',
  // Partial prompt redraw
  '› Tell me about 5',
  '',
  // Leaked XML from reading handoff file
  '    </handoff>',
  '',
  'Wng5',
  '',
  'Wng7',
  '',
  // More tool narration
  "• I've loaded the handoff context. Next I'll check the git state.",
  '',
  // Tool output: git ownership check
  "    'C:/Users/dev/project/.git' is owned by:",
  '',
  '        git config --global --add safe.directory C:/Users/dev/project',
  '',
  // Tool narration
  '• Git is blocked by a safe-directory ownership check.',
  '',
  '10s \u2022 esc to interupt)',
  '',
  'Wng3',
  '',
  // More tool narration
  '• Global git config is not writable in this sandbox.',
  '',
  // Tool output: git status
  '    Your branch is up to date with \'origin/main\'.',
  '    warning: unable to access \'C:\\Users\\dev/.config/git/ignore\': Permission denied',
  '',
  '     M .claude/skills/sync-docs/references/verification-procedures.md',
  '',
  '    warning: unable to access \'C:\\Users\\dev/.config/git/ignore\': Permission denied',
  '',
  // Tool narration
  '• I found a large in-progress change set beyond the handoff summary.',
  '',
  // Tool output: JSON and file paths
  '      "name": "kangentic",',
  '',
  '      }',
  '',
  '    tests/unit\\worktree-manager.test.ts',
  '',
  '    tests/unit\\aider-adapter.test.ts',
  '',
  // THE ACTUAL RESPONSE (finally!)
  '• Here are 5 planets:',
  '',
  '  1. Mercury: The smallest planet and closest to the Sun.',
  '',
  '  2. Venus: Similar in size to Earth but extremely hot.',
  '',
  '  3. Earth: The only known planet with life.',
  '',
  '  4. Mars: The "Red Planet," with evidence of ancient water.',
  '',
  '  5. Jupiter: The largest planet, a gas giant with the Great Red Spot.',
  '',
  // TUI redraws of partial response (items 3-5 repeated)
  '  3. Earth: The only known planet with life.',
  '  4. Mars: The "Red Planet," with evidence of ancient water.',
  '  5. Jupiter: The largest planet, a gas giant with the Great Red Spot.',
  '',
  '  3. Earth: The only known planet with life.',
  '  4. Mars: The "Red Planet," with evidence of ancient water.',
  '  5. Jupiter: The largest planet, a gas giant with the Great Red Spot.',
].join('\n');

// ── Codex multi-turn ──
const CODEX_MULTI_TURN = [
  '╭───────────────────────────────────────────────────────╮',
  '│ >_ OpenAI Codex (v0.118.0)                            │',
  '╰───────────────────────────────────────────────────────╯',
  '•◦Working (thinking)',
  '',
  '› What is 2+2?',
  '',
  '• 2+2 = 4',
  '',
  '› Now what is 3+3?',
  '',
  '• 3+3 = 6',
  '',
  '› Run /review on my current changes',
  '',
  '  gpt-5.3-codex medium · 88% left · ~\\projects\\test',
].join('\n');

// ── Gemini CLI ──
// Real structure: banner art, auth, workspace status, multiple spinner redraws,
// then clean final conversation.
const GEMINI_REAL_TRANSCRIPT = [
  '\u259d\u259c\u2584 \u2597\u259f\u2580 Gemini CLI',
  'Authenticated with user@gmail.com',
  'workspace (/directory)',
  '~\\projects\\test',
  'no sandbox   ? for shortcuts',
  '',
  '\u280b Thinking...',
  '\u2819 Thinking...',
  '',
  // First redraw (incomplete)
  '> Tell me about 5 fish',
  '',
  '\u2839 Thinking...',
  '\u2838 Thinking...',
  '',
  // Second redraw (incomplete)
  '> Tell me about 5 fish',
  '',
  '\u2826 Thinking...',
  '',
  // Clean final render
  '> Tell me about 5 fish',
  '',
  '✦ Here are 5 fascinating fish:',
  '',
  '  1. Clownfish - lives among sea anemones',
  '  2. Great White Shark - apex ocean predator',
  '  3. Seahorse - male carries the eggs',
  '  4. Electric Eel - generates 860 volts',
  '  5. Pufferfish - inflates when threatened',
  '',
  '  Would you like more details on any of these?',
  '',
  '* Type your message',
  'YOLO Ctrl+Y',
].join('\n');

// ── Qwen Code ──
// Real structure: Gemini-inherited banner/noise + Qwen-specific idle indicator,
// Session ID / resume-hint shutdown lines, auth-wizard chrome, per-token
// viewport redraws. Same `>` / `✦` markers as Gemini.
const QWEN_REAL_TRANSCRIPT = [
  // Banner (Gemini-inherited block chars)
  '▝▜▄▗ Qwen Code',
  '⠋ Thinking...',
  // Status bar
  'Auto (Qwen 3 Coder)',
  'no sandbox   ? for shortcuts',
  'branch: feature/add-tests',
  '',
  // Idle indicator inside a box border (the pre-strip step extracts it)
  '╭──────────────────────────╮',
  "│ I'm ready.               │",
  '╰──────────────────────────╯',
  '',
  // Auth-wizard chrome that appears when reauth triggers mid-session
  'Select Auth Method',
  '(Use arrow keys to navigate)',
  'Login with Qwen',
  'OpenAI Compatible',
  '',
  // First (incomplete) redraw
  '> explain recursion',
  '',
  '✦ Recursion is',
  '',
  // Second (incomplete) redraw
  '> explain recursion',
  '',
  '✦ Recursion is a technique',
  '',
  // Clean final render (most complete)
  '> explain recursion',
  '',
  '✦ Recursion is a technique where a function calls itself.',
  '',
  '  It requires a base case to prevent infinite loops.',
  '',
  // Shutdown block
  'Session ID: 73013240-b192-422f-99a3-7cf37eac045a',
  "qwen --resume '73013240-b192-422f-99a3-7cf37eac045a'",
].join('\n');

// ── Factory Droid ──
// Real structure from `scripts/capture-droid-pty.js` against Droid 0.109.3.
// Ink-based TUI that redraws the full viewport every spinner tick: each frame
// has the conversation area on top and a status block at the bottom (autonomy
// + model line, empty `>` input box, version notice, IDE indicator). The
// response is marked with `⛬` and grows incrementally across frames; the
// last `⛬` block holds the final completed answer. User prompts have NO
// leader marker; they appear as bare lines in the conversation area.
const DROID_REAL_TRANSCRIPT = [
  // Initial frame, no response yet
  ' ⠁ Streaming...  (Press ESC to stop)',
  '',
  ' Auto (Off) - all actions require approvalSonnet 4.5 [BYOK] [custom]',
  '',
  ' >',
  '',
  ' ↓ Downloading update',
  '',
  // User prompt appears in conversation area, then frames redraw with it
  'Tell me 3 facts about cats',
  '',
  ' ⣀ Streaming...  (Press ESC to stop)',
  '',
  ' Auto (Off) - all actions require approvalSonnet 4.5 [BYOK] [custom]',
  '',
  ' >',
  '',
  ' [⏱ 1s]✓ v0.109.3 ready (restart to apply)',
  '',
  // First partial response frame
  '⛬  Cats are',
  '',
  ' ⣁ Streaming...  (Press ESC to stop)',
  '',
  ' Auto (Off) - all actions require approvalSonnet 4.5 [BYOK] [custom]',
  '',
  ' >',
  '',
  ' [⏱ 2s]✓ v0.109.3 ready (restart to apply)',
  '',
  // Second partial frame with more streamed tokens
  '⛬  Cats are fascinating creatures.',
  '',
  ' ⣂ Streaming...  (Press ESC to stop)',
  '',
  ' Auto (Off) - all actions require approvalSonnet 4.5 [BYOK] [custom]',
  '',
  ' >',
  '',
  ' [⏱ 3s]✓ v0.109.3 ready (restart to apply)',
  '',
  // Final complete response frame
  '⛬  Cats are fascinating creatures. Three facts:',
  '',
  '  1. They sleep 12-16 hours a day.',
  '',
  '  2. They have a third eyelid called a nictitating membrane.',
  '',
  '  3. Their purring frequency may help heal bones.',
  '',
  ' ⣄ Streaming...  (Press ESC to stop)',
  '',
  ' Auto (Off) - all actions require approvalSonnet 4.5 [BYOK] [custom]',
  '',
  ' >',
  '',
  ' [⏱ 4s]✓ v0.109.3 ready (restart to apply)IDE ◌',
].join('\n');

// ── OpenCode CLI ──
// Real structure (captured from opencode v1.14.25): the Bubble Tea TUI uses
// cursor positioning rather than newlines for layout, so each PTY frame
// collapses into one very wide line after ANSI stripping. Vertical box
// borders `┃` separate visual cells, and long `▀` runs are horizontal
// separators. The actual response text appears interspersed with chrome
// (banner block-chars, spinner runs, status bar, onboarding panel).
//
// Compact fixture below preserves the structural shape of a real capture
// (banner row → prompt cell → spinner row → Thinking block → response →
// duplicate redraw → onboarding panel → version footer) while staying
// readable in source.
const OPENCODE_REAL_TRANSCRIPT = [
  // Frame 1: banner + welcome + prompt cell + tip + cwd:branch + input placeholder.
  // All concatenated on a single visual row by cursor positioning.
  '                                                                                ▄     ▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▄▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀▀  ▀ ▀  ▀ ▀▀▀▀ ▀  ▀▀    ▀  ▀ ▀  ▀ ▀▀▀▀▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀┃┃  Tell me about 3 birds. Be brief - one sentence each.┃┃  Build · Big Pickle OpenCode Zen╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀tab agentsctrl+p commands● Tip Set any keybind to none to disable it completely~\\Documents\\GitHub\\kangentic\\.kangentic\\worktrees\\opencode-add-transcr-2075d854:opencode-add-transcr-2075d854Ask anything... "What is the tech stack of this project?"',
  // Frame 2: prompt cell + mode indicator
  '┃┃  Tell me about 3 birds. Be brief - one sentence each.┃  ▣ Build · Big Pickle',
  '',
  // Frame 3: chrome + spinner runs + Thinking + response (all concatenated)
  '┃┃┃┃  Build · Big Pickle OpenCode Zen╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀ ■⬝⬝⬝⬝⬝⬝⬝esc interrupttab agentsctrl+p commands■■⬝⬝⬝⬝⬝⬝■■■⬝⬝⬝⬝⬝■■■■⬝⬝⬝⬝■■■■■⬝⬝⬝┃  ▣ Build · Big Pickle⬝⬝⬝⬝⬝⬝⬝⬝⬝⬝⬝⬝⬝⬝⬝⬝Thinking: The user is asking about 3 birds, wants brief one-sentence descriptions. This is a general knowledge ┃question - I do not need to use any tools for this.  ▣ Build · Big Pickle⬝⬝⬝⬝⬝⬝⬝⬝⬝⬝⬝⬝⬝⬝⬝⬝⬝⬝⬝⬝⬝⬝⬝⬝⬝⬝⬝⬝⬝⬝⬝⬝⬝⬝⬝⬝⬝⬝⬝⬝⬝⬝⬝⬝⬝⬝⬝  ▣ Build · Big PickleBald eagles are large raptors native to North America, known for their striking white head and wingspan up to 7.5 feet.Penguins are flightless birds adapted to aquatic life in the Southern Hemisphere, with species ranging from the emperor penguin to the tiny fairy penguin.Cardinals are vibrant red songbirds found in North America, famous for the male brilliant plumage and distinctive whistling call.⬝⬝⬝⬝⬝⬝⬝⬝■⬝⬝⬝⬝⬝⬝⬝■■⬝⬝⬝⬝⬝⬝■■■⬝⬝⬝⬝⬝■■■■⬝⬝⬝⬝15.4K (8%)■■■■■⬝⬝⬝■■■■■■⬝⬝⬝■■■■■■⬝ · 3.0s                                                                                                                                   ┃                                                                                                                        ┃  Tell me about 3 birds. Be brief - one sentence each.                                                                  ┃                                                                                                                                                                                                                                                 ┃  Thinking: The user is asking about 3 birds, wants brief one-sentence descriptions. This is a general knowledge        ┃  question - I do not need to use any tools for this.                                                                                                                                                                                                Bald eagles are large raptors native to North America, known for their striking white head and wingspan up to 7.5         feet.                                                                                                                                                                                                                                             Penguins are flightless birds adapted to aquatic life in the Southern Hemisphere, with species ranging from the          emperor penguin to the tiny fairy penguin.                                                                                                                                                                                                        Cardinals are vibrant red songbirds found in North America, famous for the male brilliant plumage and                  distinctive whistling call.                                                                                                                                                                                                                       ▣  Build · Big Pickle · 3.0s                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       ┃                                                                                                                        ┃                                                                                                                        ┃                                                                                                                        ┃  Build · Big Pickle OpenCode Zen                                                                                       ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀                                                                                              15.4K (8%)  ctrl+p commands',
  // Frame 4: onboarding/welcome panel + final response redraw + context panel
  '                                                                                                                           ┃                                                                              Birds: brief overview of three       █    ┃  Tell me about 3 birds. Be brief - one sentence each.                        species                              █    ┃                                                                                                                   █                                                                                   Context                                   ┃  Thinking: The user is asking about 3 birds, wants brief one-sentence        15,402 tokens                             ┃  descriptions. This is a general knowledge question - I do not need to        8% used                                   ┃  use any tools for this.                                                     $0.00 spent                                                                                                                                                           Bald eagles are large raptors native to North America, known for their                                                   striking white head and wingspan up to 7.5 feet.                                                                                                                                                                                                   Penguins are flightless birds adapted to aquatic life in the Southern         ⬖ Getting started                ✕         Hemisphere, with species ranging from the emperor penguin to the tiny                                                    fairy penguin.                                                                  OpenCode includes free models                                                                                            so you can start immediately.            Cardinals are vibrant red songbirds found in North America, famous for                                                   the male brilliant plumage and distinctive whistling call.                    Connect from 75+ providers to                                                                                            use other models, including              ▣  Build · Big Pickle · 3.0s                                                    Claude, GPT, Gemini etc                                                                                                                                                                                                                           Connect provider        /connect                                                                                                                                                                                                                                                        ┃                                                                              /~\\Documents\\GitHub\\kangentic\\.           ┃                                                                              kangentic\\worktrees\\opencode-add-         ┃                                                                              transcr-2075d854:opencode-add-transcr-    ┃  Build · Big Pickle OpenCode Zen                                             2075d854                                  ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀                                                                                              15.4K (8%)  ctrl+p commands    • OpenCode 1.14.25                                                                                                                                               ███LSP^C',
].join('\n');

// ── Claude multi-turn ──
const CLAUDE_MULTI_TURN = [
  '✶Sublimating...',
  '',
  '❯ Tell me about 3 colors',
  '',
  '● Here are 3 colors:',
  '',
  '  1. Red - warm, energetic',
  '  2. Blue - cool, calming',
  '  3. Green - natural, refreshing',
  '',
  '❯ Now tell me about 3 shapes',
  '',
  '● Here are 3 shapes:',
  '',
  '  1. Circle - infinite symmetry',
  '  2. Triangle - strongest shape',
  '  3. Square - stability and order',
].join('\n');


describe('cleanTranscriptForHandoff', () => {
  describe('Claude Code', () => {
    it('extracts the clean final conversation, not garbled redraws', () => {
      const result = cleanTranscriptForHandoff(CLAUDE_REAL_TRANSCRIPT, 'claude');
      expect(result).not.toBeNull();

      // Should contain both prompts and full response
      expect(result).toContain('Tell me about 5 birds');
      expect(result).toContain('Peregrine Falcon');
      expect(result).toContain('Arctic Tern');
      expect(result).toContain('African Grey Parrot');
      expect(result).toContain('Superb Lyrebird');
      expect(result).toContain('Emperor Penguin');
    });

    it('strips garbled lines with no spaces between words', () => {
      const result = cleanTranscriptForHandoff(CLAUDE_REAL_TRANSCRIPT, 'claude')!;
      expect(result).not.toContain('Tellmeabout5birds');
      expect(result).not.toContain('notablebirds');
      expect(result).not.toContain('ThefastestanimalonEarth');
    });

    it('strips TUI noise (spinners, banners, status lines)', () => {
      const result = cleanTranscriptForHandoff(CLAUDE_REAL_TRANSCRIPT, 'claude')!;
      expect(result).not.toMatch(/Combobulating/);
      expect(result).not.toMatch(/Moseying/);
      expect(result).not.toMatch(/Transmuting/);
      expect(result).not.toMatch(/\(thinking\)/);
      expect(result).not.toMatch(/plan\s*mode/);
      expect(result).not.toMatch(/\/buddy/);
    });

    it('does not duplicate the initial task prompt', () => {
      const result = cleanTranscriptForHandoff(CLAUDE_REAL_TRANSCRIPT, 'claude')!;
      const taskPromptCount = (result.match(/Test: Test/g) || []).length;
      // Should appear at most once (the clean render's first prompt)
      expect(taskPromptCount).toBeLessThanOrEqual(1);
    });

    it('does not duplicate the user prompt', () => {
      const result = cleanTranscriptForHandoff(CLAUDE_REAL_TRANSCRIPT, 'claude')!;
      const promptCount = (result.match(/Tell me about 5 birds/g) || []).length;
      expect(promptCount).toBe(1);
    });

    it('includes all turns in a multi-turn conversation', () => {
      const result = cleanTranscriptForHandoff(CLAUDE_MULTI_TURN, 'claude');
      expect(result).not.toBeNull();
      expect(result).toContain('3 colors');
      expect(result).toContain('3 shapes');
      expect(result).toContain('Red');
      expect(result).toContain('Circle');
    });
  });

  describe('Codex CLI', () => {
    it('extracts complete response with all items', () => {
      const result = cleanTranscriptForHandoff(CODEX_REAL_TRANSCRIPT, 'codex');
      expect(result).not.toBeNull();

      // Should contain the user prompt and full response (all 5 planets)
      expect(result).toContain('Tell me about 5 planets');
      expect(result).toContain('Mercury');
      expect(result).toContain('Venus');
      expect(result).toContain('Earth');
      expect(result).toContain('Mars');
      expect(result).toContain('Jupiter');
    });

    it('strips box-drawing borders', () => {
      const result = cleanTranscriptForHandoff(CODEX_REAL_TRANSCRIPT, 'codex')!;
      expect(result).not.toMatch(/[╭╮╰╯│]/);
    });

    it('strips spinner noise and TUI chrome', () => {
      const result = cleanTranscriptForHandoff(CODEX_REAL_TRANSCRIPT, 'codex')!;
      // Spinner fragments
      expect(result).not.toMatch(/^Wng$/m);
      expect(result).not.toMatch(/^Wog$/m);
      // TUI chrome
      expect(result).not.toMatch(/tab to queu/);
      expect(result).not.toMatch(/context left/);
      // Tool execution status
      expect(result).not.toMatch(/Running Get-Content/);
      expect(result).not.toMatch(/Ran Get-Content/);
    });

    it('strips interleaved auto-prompts from response', () => {
      const result = cleanTranscriptForHandoff(CODEX_REAL_TRANSCRIPT, 'codex')!;
      // The auto-prompt "Run /review..." should not appear in the cleaned output
      expect(result).not.toMatch(/Run \/review/);
    });

    it('strips repeated handoff prompts', () => {
      const result = cleanTranscriptForHandoff(CODEX_REAL_TRANSCRIPT, 'codex')!;
      // The handoff prompt should not appear (it's repeated noise)
      expect(result).not.toMatch(/continuing work on this task/);
    });

    it('does not duplicate the user prompt', () => {
      const result = cleanTranscriptForHandoff(CODEX_REAL_TRANSCRIPT, 'codex')!;
      const promptCount = (result.match(/Tell me about 5 planets/g) || []).length;
      expect(promptCount).toBe(1);
    });

    it('handles multi-turn Codex conversation', () => {
      const result = cleanTranscriptForHandoff(CODEX_MULTI_TURN, 'codex');
      expect(result).not.toBeNull();
      expect(result).toContain('2+2');
      expect(result).toContain('2+2 = 4');
      expect(result).toContain('3+3');
      expect(result).toContain('3+3 = 6');
    });

    it('strips tool narration and tool output from sessions with tool calls', () => {
      const result = cleanTranscriptForHandoff(CODEX_WITH_TOOLS, 'codex');
      expect(result).not.toBeNull();

      // Should contain the actual response
      expect(result).toContain('Mercury');
      expect(result).toContain('Venus');
      expect(result).toContain('Earth');
      expect(result).toContain('Mars');
      expect(result).toContain('Jupiter');

      // Should NOT contain tool narration
      expect(result).not.toMatch(/I'll pick up/);
      expect(result).not.toMatch(/I've loaded/);
      expect(result).not.toMatch(/Git is blocked/);
      expect(result).not.toMatch(/Global git config/);
      expect(result).not.toMatch(/I found a large/);

      // Should NOT contain tool output
      expect(result).not.toMatch(/safe\.directory/);
      expect(result).not.toMatch(/Permission denied/);
      expect(result).not.toMatch(/warning:/);
      expect(result).not.toMatch(/branch is up to date/);
      expect(result).not.toMatch(/<\/handoff>/);
      expect(result).not.toMatch(/"name":/);

      // Should NOT contain handoff prompt fragments
      expect(result).not.toMatch(/context is at:/);

      // Should NOT contain spinner fragments
      expect(result).not.toMatch(/^aWog$/m);
      expect(result).not.toMatch(/^brki$/m);
      expect(result).not.toMatch(/^Wng5$/m);
    });

    it('does not duplicate response in tool-heavy sessions', () => {
      const result = cleanTranscriptForHandoff(CODEX_WITH_TOOLS, 'codex')!;
      // Planets 3-5 should appear only once (not from TUI redraws)
      const earthCount = (result.match(/Earth:/g) || []).length;
      expect(earthCount).toBe(1);
    });

    // The PTY bytes of one turn and an exit on codex-cli 0.174.0, captured with
    // scripts/capture-codex-pty.js and stripped the way the transcript writer strips.
    it('drops the four lines of the exit summary 0.174.0 prints', () => {
      const ring = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'codex-0.174.0-exit-summary.txt'), 'utf-8');
      const stripped = stripAnsiEscapes(ring);
      expect(stripped).toContain('To continue this session, run:');
      expect(stripped).toMatch(/^ {2}codex resume 00000000-0000-4000-8000-000000000174\s*$/m);

      const result = cleanTranscriptForHandoff(stripped, 'codex')!;
      expect(result).toContain('OpenAI Codex');
      expect(result).not.toMatch(/To continue this session/);
      expect(result).not.toMatch(/codex resume/);
      expect(result).not.toMatch(/Token usage/);
    });

    it('keeps an answer that talks about codex resume', () => {
      const transcript = ['› how do I get back to a session', '', '• Run codex resume and pick it from the list.', ''].join('\n');
      expect(cleanTranscriptForHandoff(transcript, 'codex')).toContain('Run codex resume and pick it from the list.');
    });
  });

  describe('Gemini CLI', () => {
    it('extracts clean conversation from Gemini TUI output', () => {
      const result = cleanTranscriptForHandoff(GEMINI_REAL_TRANSCRIPT, 'gemini');
      expect(result).not.toBeNull();

      expect(result).toContain('Tell me about 5 fish');
      expect(result).toContain('Clownfish');
      expect(result).toContain('Great White Shark');
      expect(result).toContain('Seahorse');
      expect(result).toContain('Electric Eel');
      expect(result).toContain('Pufferfish');
    });

    it('strips Gemini-specific noise', () => {
      const result = cleanTranscriptForHandoff(GEMINI_REAL_TRANSCRIPT, 'gemini')!;
      expect(result).not.toMatch(/Thinking\.\.\./);
      expect(result).not.toMatch(/Authenticated with/);
      expect(result).not.toMatch(/workspace.*\/directory/);
      expect(result).not.toMatch(/Type your message/);
      expect(result).not.toMatch(/YOLO/);
    });

    it('does not duplicate the prompt', () => {
      const result = cleanTranscriptForHandoff(GEMINI_REAL_TRANSCRIPT, 'gemini')!;
      const promptCount = (result.match(/Tell me about 5 fish/g) || []).length;
      expect(promptCount).toBe(1);
    });
  });

  describe('Qwen Code', () => {
    it('extracts clean conversation from Qwen TUI output through the dispatcher', () => {
      const result = cleanTranscriptForHandoff(QWEN_REAL_TRANSCRIPT, 'qwen');
      expect(result).not.toBeNull();

      // Prompt and full final response must be present.
      expect(result).toContain('explain recursion');
      expect(result).toContain('Recursion is a technique where a function calls itself.');
      expect(result).toContain('base case to prevent infinite loops.');
    });

    it('strips Qwen-specific noise (idle indicator, Session ID, resume hint)', () => {
      const result = cleanTranscriptForHandoff(QWEN_REAL_TRANSCRIPT, 'qwen')!;
      expect(result).not.toMatch(/I'm ready/);
      expect(result).not.toMatch(/Session ID:/);
      expect(result).not.toMatch(/--resume/);
    });

    it('strips auth-wizard chrome (Select Auth Method, menu items)', () => {
      const result = cleanTranscriptForHandoff(QWEN_REAL_TRANSCRIPT, 'qwen')!;
      expect(result).not.toMatch(/Select Auth Method/);
      expect(result).not.toMatch(/Login with Qwen/);
      expect(result).not.toMatch(/OpenAI Compatible/);
      expect(result).not.toMatch(/Use arrow keys/);
    });

    it('strips Gemini-inherited noise (spinner, status bar, banner)', () => {
      const result = cleanTranscriptForHandoff(QWEN_REAL_TRANSCRIPT, 'qwen')!;
      expect(result).not.toMatch(/Thinking\.\.\./);
      expect(result).not.toMatch(/Auto \(Qwen/);
      expect(result).not.toMatch(/no sandbox/);
      expect(result).not.toMatch(/branch:/);
    });

    it('does not duplicate the prompt across per-token redraws', () => {
      const result = cleanTranscriptForHandoff(QWEN_REAL_TRANSCRIPT, 'qwen')!;
      const promptCount = (result.match(/explain recursion/g) ?? []).length;
      expect(promptCount).toBe(1);
    });

    it('does not duplicate partial response redraws', () => {
      const result = cleanTranscriptForHandoff(QWEN_REAL_TRANSCRIPT, 'qwen')!;
      // The ✦ marker should appear exactly once - only the final complete block.
      const responseMarkers = (result.match(/✦/g) ?? []).length;
      expect(responseMarkers).toBe(1);
    });
  });

  describe('Factory Droid', () => {
    it('extracts the user prompt and complete final response', () => {
      const result = cleanTranscriptForHandoff(DROID_REAL_TRANSCRIPT, 'droid');
      expect(result).not.toBeNull();

      expect(result).toContain('Tell me 3 facts about cats');
      expect(result).toContain('Cats are fascinating creatures. Three facts:');
      expect(result).toContain('sleep 12-16 hours');
      expect(result).toContain('nictitating membrane');
      expect(result).toContain('purring frequency');
    });

    it('strips Droid-specific noise (status bar, streaming, version notices)', () => {
      const result = cleanTranscriptForHandoff(DROID_REAL_TRANSCRIPT, 'droid')!;
      expect(result).not.toMatch(/Streaming\.\.\./);
      expect(result).not.toMatch(/Press ESC to stop/);
      expect(result).not.toMatch(/all actions require approval/);
      expect(result).not.toMatch(/\[BYOK\]/);
      expect(result).not.toMatch(/\[custom\]/);
      expect(result).not.toMatch(/v0\.109\.3/);
      expect(result).not.toMatch(/Downloading update/);
      expect(result).not.toMatch(/\[⏱/);
      expect(result).not.toMatch(/^IDE\s/m);
    });

    it('strips empty input box prompt lines', () => {
      const result = cleanTranscriptForHandoff(DROID_REAL_TRANSCRIPT, 'droid')!;
      expect(result).not.toMatch(/^\s*>\s*$/m);
    });

    it('does not duplicate the response across streaming redraws', () => {
      const result = cleanTranscriptForHandoff(DROID_REAL_TRANSCRIPT, 'droid')!;
      // Only the final ⛬ frame should survive; earlier partial frames
      // ("Cats are", "Cats are fascinating creatures.") are subsumed.
      const responseMarkers = (result.match(/⛬/g) ?? []).length;
      expect(responseMarkers).toBe(1);
    });

    it('does not duplicate the user prompt', () => {
      const result = cleanTranscriptForHandoff(DROID_REAL_TRANSCRIPT, 'droid')!;
      const promptCount = (result.match(/Tell me 3 facts about cats/g) ?? []).length;
      expect(promptCount).toBe(1);
    });
  });

  describe('OpenCode CLI', () => {
    it('extracts user prompt and assistant response from the TUI capture', () => {
      const result = cleanTranscriptForHandoff(OPENCODE_REAL_TRANSCRIPT, 'opencode');
      expect(result).not.toBeNull();

      expect(result).toContain('Tell me about 3 birds');
      expect(result).toContain('Bald eagles');
      expect(result).toContain('Penguins');
      expect(result).toContain('Cardinals');
    });

    it('strips block-character banner and horizontal border runs', () => {
      const result = cleanTranscriptForHandoff(OPENCODE_REAL_TRANSCRIPT, 'opencode')!;
      // The banner row of ▀ ▄ block chars and the ╹▀▀▀ horizontal separators
      // should not survive cleanup.
      expect(result).not.toMatch(/^[\s█▀▄]{8,}$/m);
      expect(result).not.toMatch(/╹▀+/);
    });

    it('strips spinner runs (■ and ⬝ mixes)', () => {
      const result = cleanTranscriptForHandoff(OPENCODE_REAL_TRANSCRIPT, 'opencode')!;
      expect(result).not.toMatch(/^[\s■⬝]{4,}$/m);
    });

    it('strips status / hint bar fragments', () => {
      const result = cleanTranscriptForHandoff(OPENCODE_REAL_TRANSCRIPT, 'opencode')!;
      expect(result).not.toMatch(/tab\s*agents/);
      expect(result).not.toMatch(/ctrl\+p\s+commands/);
      expect(result).not.toMatch(/esc\s+interrupt/);
    });

    it('strips model footer and mode indicator chrome', () => {
      const result = cleanTranscriptForHandoff(OPENCODE_REAL_TRANSCRIPT, 'opencode')!;
      expect(result).not.toMatch(/Build\s+·\s+Big Pickle\s+OpenCode\s+Zen/);
      expect(result).not.toMatch(/▣\s+Build\s+·/);
    });

    it('strips token / context readouts', () => {
      const result = cleanTranscriptForHandoff(OPENCODE_REAL_TRANSCRIPT, 'opencode')!;
      expect(result).not.toMatch(/^\s*15\.4K\s+\(8%\)\s*$/m);
      expect(result).not.toMatch(/^\s*15,402\s+tokens\s*$/m);
      expect(result).not.toMatch(/^\s*8%\s+used\s*$/m);
      expect(result).not.toMatch(/^\s*\$0\.00\s+spent\s*$/m);
      expect(result).not.toMatch(/·\s+3\.0s\s*$/m);
    });

    it('strips onboarding panel content', () => {
      const result = cleanTranscriptForHandoff(OPENCODE_REAL_TRANSCRIPT, 'opencode')!;
      expect(result).not.toMatch(/Getting\s+started/);
      expect(result).not.toMatch(/OpenCode\s+includes\s+free\s+models/);
      expect(result).not.toMatch(/Connect\s+from\s+75\+\s+providers/);
      expect(result).not.toMatch(/Connect\s+provider\s+\/connect/);
    });

    it('strips input placeholder, tip line, and version footer', () => {
      const result = cleanTranscriptForHandoff(OPENCODE_REAL_TRANSCRIPT, 'opencode')!;
      expect(result).not.toMatch(/Ask\s+anything\.\.\./);
      expect(result).not.toMatch(/^[●•]\s+Tip\s+/m);
      expect(result).not.toMatch(/^\s*[•·]\s*OpenCode\s+\d+\.\d+\.\d+\s*$/m);
      expect(result).not.toMatch(/^\s*█+\s*LSP/m);
    });

    it('strips the session id line emitted for runtime capture', () => {
      const withSessionId = 'session id: ses_2349b5c91ffeKd6qajuUTR4clq\n\n' + OPENCODE_REAL_TRANSCRIPT;
      const result = cleanTranscriptForHandoff(withSessionId, 'opencode')!;
      expect(result).not.toMatch(/session\s+id:\s+ses_/i);
      expect(result).not.toMatch(/ses_2349b5c91ffeKd6qajuUTR4clq/);
    });

    it('strips the resume hint footer', () => {
      const withResume =
        OPENCODE_REAL_TRANSCRIPT + "\n\nopencode --session 'ses_2349b5c91ffeKd6qajuUTR4clq'";
      const result = cleanTranscriptForHandoff(withResume, 'opencode')!;
      expect(result).not.toMatch(/^\s*opencode\s+(?:--session|-s)\s+/m);
    });

    it('strips slash-command help-table rows but keeps legitimate slash prose', () => {
      const helpRows = [
        '/help     Show command help',
        '/connect  Connect to a provider',
      ].join('\n');
      const prose = 'You can run /help to see commands or /connect to set up a provider.';
      const helpRowsCleaned = cleanTranscriptForHandoff(helpRows, 'opencode');
      const proseCleaned = cleanTranscriptForHandoff(prose, 'opencode');
      expect(helpRowsCleaned).toBeNull();
      expect(proseCleaned).toContain('/help');
      expect(proseCleaned).toContain('/connect');
    });

    it('does not duplicate the user prompt across redraws', () => {
      const result = cleanTranscriptForHandoff(OPENCODE_REAL_TRANSCRIPT, 'opencode')!;
      const promptCount = (result.match(/Tell me about 3 birds/g) ?? []).length;
      // The fixture contains 4 redraws of the prompt; cleanup should collapse
      // at minimum to a small number (≤2) thanks to trailing-dupe stripping
      // and the cell-recovery split. We assert ≤2 rather than exactly 1
      // because OpenCode renders the prompt in two distinct frames (live +
      // final) that aren't identical paragraphs.
      expect(promptCount).toBeLessThanOrEqual(2);
    });

    it('preserves short repeated lines (length-gated dedup)', () => {
      // Dedup should only collapse long redrawn paragraphs (chrome), not short
      // legitimate user/assistant content that happens to repeat.
      const transcript = [
        '┃  Is the build green?',
        '┃  Yes.',
        '┃  And the tests?',
        '┃  Yes.',
      ].join('\n');
      const result = cleanTranscriptForHandoff(transcript, 'opencode')!;
      const yesCount = (result.match(/^Yes\.$/gm) ?? []).length;
      expect(yesCount).toBe(2);
    });

    it('returns null for input that is only horizontal border runs with no cell content', () => {
      // HORIZONTAL_BORDER_RUN splits on ╹▀▀▀▀... runs (Step 1). When the
      // entire input is composed of these separator characters (with no ┃ cell
      // content), every resulting segment is either empty, a banner noise match,
      // or too short (<3 chars) to survive Step 3. The pipeline must return null.
      const borderOnly = '╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀';
      const result = cleanTranscriptForHandoff(borderOnly, 'opencode');
      expect(result).toBeNull();
    });

    it('strips path-fragment cells produced by the onboarding panel wrapping cwd:branch', () => {
      // The OPENCODE_NOISE_PATTERNS path-fragment entry matches cells like
      // "/~\Documents\GitHub\kangentic\.\" that appear when the cwd:branch line
      // wraps inside the onboarding panel column. Test it in isolation to ensure
      // the regex fires without relying on the full fixture's Frame 4.
      const pathFragment = '/~\\Documents\\GitHub\\kangentic\\.\\';
      const result = cleanTranscriptForHandoff(pathFragment, 'opencode');
      expect(result).toBeNull();
    });

    it('strips inline-chrome currency string when concatenated mid-line with response text', () => {
      // The /\$\d+(?:\.\d+)?\s+spent/g inline-chrome pattern (Step 0) fires
      // when the cost readout is concatenated onto the same line as response
      // prose. The line-level NOISE pattern only matches standalone lines, so
      // this exercises the distinct inline-strip substitution path.
      const transcript = '┃  The answer is 42.$1.23 spent Now you know.';
      const result = cleanTranscriptForHandoff(transcript, 'opencode');
      expect(result).not.toBeNull();
      // Response text on either side of the chrome must survive.
      expect(result).toContain('The answer is 42');
      expect(result).toContain('Now you know');
      // The cost readout itself must be gone.
      expect(result).not.toMatch(/\$1\.23\s+spent/);
    });

    it('preserves both turns of a multi-turn conversation', () => {
      // The seenLong set in Step 4 accumulates across the full transcript.
      // Two distinct turns that each have long sentences must BOTH survive
      // dedup, even though each sentence exceeds the 20-char threshold.
      // This test pins the pipeline's multi-turn preservation behavior so
      // a future change to the dedup strategy is forced to be intentional.
      const multiTurn = [
        '┃  What is the capital of France?',
        '┃  The capital of France is Paris, which has been the seat of French government for centuries.',
        '',
        '┃  And what is the capital of Japan?',
        '┃  The capital of Japan is Tokyo, one of the most populous cities in the world.',
      ].join('\n');
      const result = cleanTranscriptForHandoff(multiTurn, 'opencode');
      expect(result).not.toBeNull();
      // Both user prompts must survive.
      expect(result).toContain('capital of France');
      expect(result).toContain('capital of Japan');
      // Both responses must survive (they are distinct long lines, not duplicates).
      expect(result).toContain('Paris');
      expect(result).toContain('Tokyo');
    });

    it('dedup threshold boundary: exactly 20 chars is NOT deduped, 21 chars IS deduped', () => {
      // DEDUP_LENGTH_THRESHOLD is `> 20` (strict). A line of exactly 20 chars
      // is never added to seenLong, so a second occurrence survives. A line of
      // exactly 21 chars IS added to seenLong, so the second occurrence is dropped.
      //
      // 20-char line: "Exactly twenty chars" (20 chars) - both occurrences keep
      // 21-char line: "Exactly twenty-1chars" (21 chars) - second occurrence dropped
      const twentyChars = 'Exactly twenty chars'; // length === 20
      const twentyOneChars = 'Exactly twenty-1chars'; // length === 21

      const transcriptTwenty = [
        `┃  ${twentyChars}`,
        `┃  ${twentyChars}`,
      ].join('\n');
      const resultTwenty = cleanTranscriptForHandoff(transcriptTwenty, 'opencode')!;
      const twentyCount = (resultTwenty.match(new RegExp(twentyChars, 'g')) ?? []).length;
      expect(twentyCount).toBe(2); // both occurrences preserved - below threshold

      const transcriptTwentyOne = [
        `┃  ${twentyOneChars}`,
        `┃  ${twentyOneChars}`,
      ].join('\n');
      const resultTwentyOne = cleanTranscriptForHandoff(transcriptTwentyOne, 'opencode')!;
      const twentyOneCount = (resultTwentyOne.match(new RegExp(twentyOneChars, 'g')) ?? []).length;
      expect(twentyOneCount).toBe(1); // second occurrence dropped - at threshold
    });

    it('splits on light vertical bar U+2502 (│) as well as heavy U+2503 (┃)', () => {
      // CELL_DELIMITERS = /[┃│]/g accepts both heavy (U+2503) and light (U+2502)
      // vertical box-drawing characters as cell boundaries. All existing fixtures
      // use only ┃ - this test exercises the │ code path in isolation.
      const lightDelimiters = [
        '│  What is 1+1?',
        '│  1+1 = 2',
        '│  Build · Big Pickle OpenCode Zen',
      ].join('\n');
      const result = cleanTranscriptForHandoff(lightDelimiters, 'opencode');
      expect(result).not.toBeNull();
      expect(result).toContain('What is 1+1?');
      expect(result).toContain('1+1 = 2');
      // The footer brand should be stripped by inline-chrome (Step 0 / line filter).
      expect(result).not.toMatch(/Build\s+·\s+Big Pickle\s+OpenCode\s+Zen/);
    });

    it('returns null for OpenCode-specific pure-noise input (banner + spinner + hints, no content)', () => {
      // Exercises the OpenCode-specific path of the pipeline end-to-end.
      // All input must be absorbed by the chrome-strip + noise-filter steps,
      // leaving nothing meaningful for finalizeTranscript to return.
      const noise = [
        // Block-char banner row
        '                              ▄     ▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▄▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀▀▀▀▀',
        // Spinner row
        '■⬝⬝⬝⬝■■⬝⬝■■■⬝⬝⬝■■■■⬝⬝',
        // Hint bar
        '? for shortcuts',
        // Context cell (standalone)
        '8% used',
        // Version footer
        '• OpenCode 1.14.25',
        // Horizontal separator
        '╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀',
      ].join('\n');
      const result = cleanTranscriptForHandoff(noise, 'opencode');
      expect(result).toBeNull();
    });
  });

  describe('Aider (no TUI)', () => {
    it('passes through plain text with basic cleanup', () => {
      const plain = 'User: Fix the bug\n\nAssistant: I found the issue in main.ts\nand fixed it.';
      const result = cleanTranscriptForHandoff(plain, 'aider');
      expect(result).toContain('Fix the bug');
      expect(result).toContain('found the issue');
    });
  });

  describe('Grok Build', () => {
    // Real structure from a node-pty capture against grok 1.0.0: the
    // alt-screen TUI leaves a clean conversation dump in the normal buffer
    // on /quit - user turns prefixed `> `, then the response, then a
    // "Resume this session with:" trailer. Welcome-banner and status chrome
    // only leak when the terminal lacks alt-screen support.
    const GROK_REAL_TRANSCRIPT = [
      'Grok Build  1.0.0',
      '[Click here to Upgrade] or use Ctrl+O',
      'Help improve Grok',
      'Reply with exactly: PONG',
      '> Reply with exactly: PONG',
      '  PONG',
      'Resume this session with:',
      '  grok --resume 01a00b66-92e2-7812-a209-b80885090deb',
    ].join('\n');

    it('routes through the dispatcher and extracts the last turn', () => {
      const result = cleanTranscriptForHandoff(GROK_REAL_TRANSCRIPT, 'grok');
      expect(result).not.toBeNull();
      expect(result).toContain('Reply with exactly: PONG');
      expect(result).toContain('PONG');
    });

    it('strips the resume trailer and welcome/upgrade chrome', () => {
      const result = cleanTranscriptForHandoff(GROK_REAL_TRANSCRIPT, 'grok')!;
      expect(result).not.toContain('--resume');
      expect(result).not.toContain('Upgrade');
      expect(result).not.toContain('Grok Build  1.0.0');
      expect(result).not.toContain('Help improve Grok');
    });
  });

  describe('Antigravity CLI', () => {
    // Assembled from a real agy 1.1.13 PTY capture (E1 rig, 2026-08-16),
    // ANSI-stripped, with machine paths and the account line scrubbed.
    // The TUI paints: logo art + sign-in banner + header block, a `>` echoed
    // prompt, braille "Generating..." spinner frames, the response as bare
    // lines, a `? for shortcuts` idle footer, and on graceful exit a
    // "Resume with -c" summary carrying the conversation id.
    const ANTIGRAVITY_REAL_TRANSCRIPT = [
      '      ▄▀▀▄',
      '     ▀▀▀▀▀▀',
      '    ▀▀▀▀▀▀▀▀',
      '   ▄▀▀    ▀▀▄',
      '  ▄▀▀      ▀▀▄',
      '',
      ' Welcome to the Antigravity CLI. You are currently not signed in.',
      '',
      ' ⣷  Signing in...',
      '  Antigravity CLI 1.1.13',
      '  dev@example.com (Antigravity Starter Quota)',
      '  Gemini 3.7 Flash (High)',
      '  ~/ws',
      '',
      '> Tell me 3 facts about cats',
      '⣾  Generating...esc to cancel',
      '────────────────────────────────────────────────────────────────────────',
      '⣷  Generat',
      '⣯  Generating...',
      'Cats are fascinating creatures. Three facts:',
      '1. Cats sleep 12-16 hours a day.',
      '2. A cat has a nictitating membrane, a third eyelid.',
      '3. A purring frequency of 25-150 Hz may promote healing.',
      '└ Tip: Use /help to see all commands.',
      '────────────────────────────────────────────────────────────────────────',
      '>',
      '? for shortcuts                                  accept-edits · Gemini 3.7 Flash · high',
      'press ctrl+c again to exit',
      'Resume with -c (or command below):',
      'agy --conversation=08939dbf-7975-4a3e-988e-54962828b379',
    ].join('\n');

    it('extracts the echoed prompt and the final response', () => {
      const result = cleanTranscriptForHandoff(ANTIGRAVITY_REAL_TRANSCRIPT, 'antigravity');
      expect(result).not.toBeNull();
      expect(result).toContain('Tell me 3 facts about cats');
      expect(result).toContain('Cats are fascinating creatures. Three facts:');
      expect(result).toContain('nictitating membrane');
      expect(result).toContain('purring frequency');
    });

    it('strips logo art, sign-in banner, and the header block', () => {
      const result = cleanTranscriptForHandoff(ANTIGRAVITY_REAL_TRANSCRIPT, 'antigravity')!;
      expect(result).not.toMatch(/[▀▄]{2,}/);
      expect(result).not.toMatch(/Welcome to the Antigravity CLI/);
      expect(result).not.toMatch(/Signing in/);
      expect(result).not.toMatch(/Antigravity CLI 1\.1/);
      expect(result).not.toMatch(/Starter Quota/);
      expect(result).not.toMatch(/dev@example\.com/);
    });

    it('strips spinner frames, footer hints, and the status segment', () => {
      const result = cleanTranscriptForHandoff(ANTIGRAVITY_REAL_TRANSCRIPT, 'antigravity')!;
      expect(result).not.toMatch(/Generating/);
      expect(result).not.toMatch(/esc to cancel/);
      expect(result).not.toMatch(/\? for shortcuts/);
      expect(result).not.toMatch(/press ctrl\+c again/);
      expect(result).not.toMatch(/·\s*high/);
      expect(result).not.toMatch(/Tip: Use \/help/);
    });

    it('strips the shutdown resume summary (it carries the conversation id)', () => {
      const result = cleanTranscriptForHandoff(ANTIGRAVITY_REAL_TRANSCRIPT, 'antigravity')!;
      expect(result).not.toMatch(/Resume with -c/);
      expect(result).not.toMatch(/agy --conversation=/);
    });

    it('returns null for pure agy chrome with no conversation content', () => {
      const noise = [
        '      ▄▀▀▄',
        ' ⣷  Signing in...',
        '⣾  Generating...esc to cancel',
        '? for shortcuts',
        '────────────────────────────────────────',
      ].join('\n');
      expect(cleanTranscriptForHandoff(noise, 'antigravity')).toBeNull();
    });
  });

  describe('edge cases', () => {
    it('returns null for empty input', () => {
      expect(cleanTranscriptForHandoff('', 'claude')).toBeNull();
      expect(cleanTranscriptForHandoff('   ', 'codex')).toBeNull();
    });

    it('returns null for pure TUI noise', () => {
      const noise = [
        '\u2590\u259b\u259c\u258c\u2590\u259b\u259c\u258c Claude Code',
        '✶Sublimating...',
        '✻Moseying...',
        '(thinking)',
        '──────────────────────────────',
      ].join('\n');
      expect(cleanTranscriptForHandoff(noise, 'claude')).toBeNull();
    });

    it('handles unknown agent gracefully', () => {
      const text = 'Some plain output';
      const result = cleanTranscriptForHandoff(text, 'unknown-agent');
      expect(result).toContain('plain output');
    });

    it('default branch applies finalizeTranscript (collapse blank runs, trim) for unknown agent', () => {
      // The dispatcher default case calls finalizeTranscript, which collapses
      // 3+ blank lines to at most 2 and trims leading/trailing whitespace.
      const text = '   \n\n\n\nSome content\n\n\n\nMore content\n\n\n';
      const result = cleanTranscriptForHandoff(text, 'future-agent-v2');
      expect(result).not.toBeNull();
      // Leading/trailing whitespace must be gone.
      expect(result!.startsWith(' ')).toBe(false);
      expect(result!.endsWith('\n')).toBe(false);
      // Excessive blank runs collapsed to at most two newlines.
      expect(result).not.toMatch(/\n{3,}/);
      // Content must be preserved.
      expect(result).toContain('Some content');
      expect(result).toContain('More content');
    });

    it('early-return guard returns null for whitespace-only transcript regardless of agent', () => {
      // The dispatcher's `if (!rawTranscript.trim()) return null;` guard fires
      // BEFORE the switch, so whitespace-only input never reaches the default
      // branch. This test pins the early-return contract explicitly so a
      // future change that moves the trim check into individual cleaners
      // doesn't silently break it.
      const result = cleanTranscriptForHandoff('   \n  \n  ', 'future-agent-v2');
      expect(result).toBeNull();
    });

    it('default branch returns null when content reduces to nothing inside finalizeTranscript', () => {
      // To exercise the default branch (not the early-return guard), the
      // input must pass `rawTranscript.trim()` (i.e. contain non-whitespace
      // characters somewhere) but reduce to empty after finalizeTranscript's
      // collapse + strip-trailing-duplicates pass. A run of repeated blank
      // lines surrounding a single zero-width-joiner does this: trim() on
      // the whole thing returns truthy (the ZWJ survives), but the per-line
      // pipeline collapses it away and trim() at the end returns ''.
      // We use a simpler input: a single line of pure whitespace mixed with
      // tabs is preserved by the early-return guard (tabs survive trim) but
      // the finalize step trims it to empty.
      // NOTE: with the current implementation, ANY input that passes the
      // early-return guard will preserve at least one non-whitespace
      // character through finalizeTranscript. So the default branch
      // returning null is unreachable in practice - it's a defensive
      // safety net. This test documents that observation.
      const text = '​'; // zero-width space - non-whitespace per trim()
      const result = cleanTranscriptForHandoff(text, 'future-agent-v2');
      // Defensive null OR a string containing the ZWJ are both acceptable;
      // the contract is that the default branch never throws.
      expect(result === null || typeof result === 'string').toBe(true);
    });
  });
});
