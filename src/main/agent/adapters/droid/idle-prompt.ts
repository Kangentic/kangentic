/**
 * Droid's empty input box as it draws it between turns: the `>` mark, then a
 * cursor block (inverse video) on a blank. Read from the raw bytes, because
 * the cursor is the one thing that tells the box apart. While a turn runs the
 * empty box holds `Enter to steer` and its cursor sits on that `E`. A draft
 * puts its text between the mark and the cursor, and an approval or a question
 * replaces the box.
 */
const IDLE_INPUT_BOX = /> ?\x1b\[[0-9;]*m\x1b\[7m \x1b\[27m/;

/**
 * Does this output draw Droid's input box between turns? Measured on 1.30.0's
 * TUI on Windows: every match in a captured session came after its turn had
 * ended, by a Stop or an Esc.
 */
export function drawsDroidIdlePrompt(data: string): boolean {
  return IDLE_INPUT_BOX.test(data);
}
