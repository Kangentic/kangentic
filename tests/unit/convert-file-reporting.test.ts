/**
 * A Word, Excel or PowerPoint reader that throws on its own bug is reported
 * with its format and nothing of the file, and the drop still goes through as
 * the file's card. A file that is simply not what its extension says is not reported.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const reportMock = vi.hoisted(() => vi.fn());
const officeBlocksMock = vi.hoisted(() => vi.fn());

vi.mock('../../src/main/analytics/handled-report', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/analytics/handled-report')>();
  return { ...actual, createChokepointReporter: () => ({ report: reportMock, reset: vi.fn() }) };
});

vi.mock('../../src/main/artifacts/local/office-originals', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/artifacts/local/office-originals')>();
  return { ...actual, officeBlocks: officeBlocksMock };
});

import { convertFileReporting } from '../../src/main/artifacts/local/convert-file-reporting';
import { OfficeFileError } from '../../src/main/artifacts/local/office-originals';

describe('convertFileReporting', () => {
  beforeEach(() => {
    reportMock.mockReset();
    officeBlocksMock.mockReset();
  });

  it('reports a reader defect by format only, and still returns the card', () => {
    officeBlocksMock.mockImplementation(() => {
      throw new TypeError('Cannot read properties of undefined (reading "Quarterly secrets.xlsx")');
    });
    const converted = convertFileReporting('Quarterly secrets.xlsx', Buffer.from([1, 2, 3]));
    expect(converted.kind).toBe('document');
    expect(converted.files.map((file) => file.path)).toEqual(['Quarterly secrets.xlsx', 'index.html']);
    expect('defect' in converted).toBe(false);
    expect(reportMock).toHaveBeenCalledTimes(1);
    const [error, options] = reportMock.mock.calls[0];
    expect(error).toBeInstanceOf(TypeError);
    expect(options).toEqual({ tags: { office_kind: 'xlsx' } });
  });

  it('does not report a file that is not a readable Office file', () => {
    officeBlocksMock.mockImplementation(() => {
      throw new OfficeFileError('not a zip');
    });
    convertFileReporting('notes.docx', Buffer.from('text'));
    expect(reportMock).not.toHaveBeenCalled();
  });
});
