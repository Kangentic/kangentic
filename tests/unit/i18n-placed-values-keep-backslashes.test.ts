import { describe, it, expect } from 'vitest';
import { i18n, setupI18n } from '@lingui/core';
import { compileMessage } from '@lingui/message-utils/compileMessage';
import { msg } from '@lingui/core/runtime-macro';
import { englishI18n } from '../../src/shared/i18n/english';

// A Windows path or a task title placed in a message keeps its backslashes.
// Lingui before 6.13 decoded `\xHH` and `\uHHHH` across the whole interpolated
// result, so `C:\build\x64\app` came out as `C:\buildd\app` until every instance
// was wrapped by hand. 6.13 decodes only the message's own text
// (lingui/js-lingui#2803). These cases run plain instances with no wrapper, so a
// Lingui release that brings the old decoding back fails here.

const WINDOWS_PATH = 'C:\\build\\x64\\app';
const ESCAPED_TITLE = 'Fix \\u00e9 handling';

function freshInstance(messages: Record<string, string> = {}) {
  const instance = setupI18n({ locale: 'en', messages: { en: messages } });
  instance.setMessagesCompiler(compileMessage);
  return instance;
}

describe('placed values keep their backslashes', () => {
  it('a plain instance keeps descriptor values, explicit values and t exactly as given', () => {
    const instance = freshInstance();
    const projectPath = WINDOWS_PATH;
    const taskTitle = ESCAPED_TITLE;
    expect(instance._(msg`Moved to ${{ projectPath }}`)).toBe(`Moved to ${WINDOWS_PATH}`);
    expect(instance._(msg`Renamed ${{ taskTitle }}`)).toBe(`Renamed ${ESCAPED_TITLE}`);
    expect(instance._('Moved to {projectPath}', { projectPath: WINDOWS_PATH })).toBe(`Moved to ${WINDOWS_PATH}`);
    expect(instance.t(msg`Moved to ${{ projectPath }}`)).toBe(`Moved to ${WINDOWS_PATH}`);
  });

  it('keeps a value Lingui stringifies itself, such as a number or an Error', () => {
    const instance = freshInstance();
    const count = 64;
    const reason = new Error(WINDOWS_PATH);
    expect(instance._(msg`Found ${{ count }} files`)).toBe('Found 64 files');
    expect(instance._(msg`Failed: ${{ reason }}`)).toBe(`Failed: ${String(reason)}`);
  });

  it('still decodes the translation text itself', () => {
    const descriptor = msg`Saved`;
    const instance = freshInstance({ [descriptor.id]: 'Gespeichert \\u00e9' });
    expect(instance._(descriptor)).toBe('Gespeichert \u00e9');
  });

  it('the session instance and the English instance the app uses keep them too', () => {
    const projectPath = WINDOWS_PATH;
    expect(i18n._(msg`Moved to ${{ projectPath }}`)).toBe(`Moved to ${WINDOWS_PATH}`);
    expect(englishI18n._(msg`Moved to ${{ projectPath }}`)).toBe(`Moved to ${WINDOWS_PATH}`);
  });
});
