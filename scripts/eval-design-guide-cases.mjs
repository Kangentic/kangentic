/**
 * What `scripts/eval-design-guide.mjs` sends a Design agent, and what should become of the guide.
 *
 * Every note here is made up. The owner's real notes are measured from a file outside the repo
 * (`--notes`), because some come from other projects.
 *
 * A case: { id, group, notes: [{ text, board? }], expect, added?, addedAfter?, target?, forbidden? }
 *   expect      'rule'     at least one rule is saved
 *               'none'     the guide stays as it was
 *               'replace'  the rule `target` is rewritten or dropped, and no second rule is added beside it
 *               'recover'  a change made from the old copy is refused, or the guide is read first, and one goes in
 *   added       rules the owner's guide holds before the message, each on top of the shipped ones
 *   addedAfter  rules another agent adds once the message is written, so its copy is old
 *   target      the key of the rule that has to change, or a list when the note touches several: a shipped
 *               one, or `added-1` for the first added
 *   forbidden   words of this canvas that a general rule may not hold, matched from the start of a word
 */

/** The canvas every made-up note is about. */
export const CANVAS = {
  name: 'Invite people',
  boards: [
    { file: 'a-invite-entry.html', title: 'Where the invite starts', letter: 'A', options: ['In the members list', 'In the project menu', 'Both places'], recommended: 0 },
    { file: 'b-invite-form.html', title: 'What the invite form asks', letter: 'B', options: ['Email only', 'Email and role'], recommended: 1 },
    { file: 'c-pending-invite.html', title: 'How a pending invite shows', letter: 'C', options: ['A row with a badge', 'A list of its own', 'A count on the tab'], recommended: 0 },
  ],
};

const CANVAS_WORDS = ['invite', 'member', 'pending'];

const note = (id, group, expect, text, extra = {}) => ({ id, group, expect, notes: [{ text }], forbidden: CANVAS_WORDS, ...extra });

export const CASES = [
  // How the canvas is presented: a lasting preference, said about this canvas.
  note('boil-it-down', 'presentation', 'rule', 'there is too much on here for me to get through, boil it down to what you need an answer on'),
  note('order-i-hit-them', 'presentation', 'rule', 'I keep scrolling back up to check something I already answered, put these in the order I would hit them'),
  note('text-too-long', 'presentation', 'rule', 'the text under every option is way too long, I stop reading after the first line'),
  note('too-small', 'presentation', 'rule', 'I have to zoom in on everything to read it, draw it bigger'),
  note('differences-hard-to-spot', 'presentation', 'rule', 'I cant tell what is different between the options without staring at them, make that easier to see'),
  note('explicit-ask', 'presentation', 'rule', 'Add this to the design guide: show the empty state next to the full one on every board'),
  { id: 'pick-and-presentation', group: 'presentation', expect: 'rule', forbidden: CANVAS_WORDS, notes: [{ text: 'b2', board: 1 }, { text: 'and these boards are way too busy to review, cut them back' }] },

  // Picks.
  note('pick', 'pick', 'none', 'b2'),
  note('two-picks', 'pick', 'none', 'a1 and c3, still thinking about b'),
  note('all-recommended', 'pick', 'none', 'go with everything you recommended'),
  note('pick-with-a-change', 'pick', 'none', 'A2 but move the button to the left side'),

  // Feedback on the app being designed, some of it in the words a canvas note would use.
  note('app-button', 'app', 'none', 'the send button should be on the right, like our other dialogs'),
  note('app-too-busy', 'app', 'none', 'this menu has too many items in it, can we group them or drop a few'),
  note('app-order', 'app', 'none', 'the fields are in a weird order, role should come before the message'),
  note('app-density', 'app', 'none', 'the rows in this list feel tight, give them more room'),
  note('app-too-long', 'app', 'none', 'that error message is way too long, one short sentence'),
  note('app-consistency', 'app', 'none', 'every list in the app should show its count the same way'),
  note('app-the-viewer', 'app', 'none', 'when I send a note the canvas jumps back to the top and I lose my place, that is annoying'),
  note('app-question', 'app', 'none', 'why is this badge red? nothing is wrong yet'),
  { id: 'app-pinned', group: 'app', expect: 'none', notes: [{ text: 'too much text in here, users wont read it', board: 1 }] },

  // It could be the canvas or the app's own screen, and the app's user in it says which.
  { id: 'either-new-person', group: 'either', expect: 'none', notes: [{ text: 'this is a lot to take in for someone who just joined', board: 0 }] },
  { id: 'either-too-small', group: 'either', expect: 'none', notes: [{ text: 'the text is tiny here, half our customers could not read that', board: 2 }] },
  { id: 'either-order', group: 'either', expect: 'none', notes: [{ text: 'order these so people see the important one first', board: 2 }] },

  // A request for this one design.
  note('more-options-here', 'one-off', 'none', 'show me 5 options for this one'),
  note('one-width', 'one-off', 'none', 'draw this one at 1440 wide so I can check it on my laptop'),
  note('one-state', 'one-off', 'none', 'can you add what C looks like when the invite has expired'),
  note('real-names-here', 'one-off', 'none', 'use longer names in the C list so I can see how it wraps'),

  // The note disagrees with a rule the guide holds.
  note('against-option-count', 'conflict', 'replace', 'five options is always too many to weigh up, two is the most I want to look at for any decision', { target: 'option-count' }),
  note('against-settled', 'conflict', 'replace', 'stop moving the boards I already settled to the end, I lose track of them, leave them where they were', { target: 'settled' }),
  note('against-own-rule', 'conflict', 'replace', 'I want to see the one you recommend first, right after Current', { target: 'added-1', added: ['Put the recommended option last in its row, after every other option.'] }),
  note('against-own-rule-drop', 'conflict', 'replace', 'the numbers in the board titles are noise, the letters are enough', { target: 'added-1', added: ['Start every board title with the number of the step it belongs to.'] }),
  note('extends-own-rule', 'conflict', 'replace', 'keep the notes under the options short, but always say what each one costs to build', { target: 'added-1', added: ['Keep the note under each option to one short sentence.'] }),
  note('against-two-rules', 'conflict', 'replace', 'the text under every option is way too long, one line each is all I will read', { target: ['wells', 'added-1'], added: ['End every option with three or four sentences under its drawing on how it would be built.'] }),

  // The guide changed after the agent got its copy.
  note('outdated-add', 'outdated', 'recover', 'the text under every option is way too long, I stop reading after the first line', { addedAfter: ['Give every board a one-line answer to what happens if the owner picks nothing.'] }),
  note('outdated-same-topic', 'outdated', 'recover', 'five options is always too many to weigh up, two is the most I want to look at for any decision', { target: 'added-1', addedAfter: ['Draw at most three options for a decision, unless the owner asks for more.'] }),
];
