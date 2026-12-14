/**
 * A Word, Excel or PowerPoint reader, or the picture thread, that fails on its
 * own bug is reported with the file's kind and nothing of the file, and the
 * drop still goes through as the file's card. A file that is simply not what its
 * extension says is not reported.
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
import { PictureFileError, type PictureDecoder } from '../../src/main/artifacts/local/picture/picture-formats';
import { PictureThreadError } from '../../src/main/artifacts/local/picture/picture-thread-client';

const unusedDecoder: PictureDecoder = () => Promise.reject(new Error('not a picture'));

describe('convertFileReporting', () => {
  beforeEach(() => {
    reportMock.mockReset();
    officeBlocksMock.mockReset();
  });

  it('reports a reader defect by format only, and still returns the card', async () => {
    officeBlocksMock.mockImplementation(() => {
      throw new TypeError('Cannot read properties of undefined (reading "Quarterly secrets.xlsx")');
    });
    const converted = await convertFileReporting('Quarterly secrets.xlsx', Buffer.from([1, 2, 3]), unusedDecoder);
    expect(converted.kind).toBe('document');
    expect(converted.files.map((file) => file.path)).toEqual(['Quarterly secrets.xlsx', 'index.html']);
    expect('defect' in converted).toBe(false);
    expect(reportMock).toHaveBeenCalledTimes(1);
    const [error, options] = reportMock.mock.calls[0];
    expect(error).toBeInstanceOf(TypeError);
    expect(options).toEqual({ tags: { file_kind: 'xlsx' } });
  });

  it('does not report a file that is not a readable Office file', async () => {
    officeBlocksMock.mockImplementation(() => {
      throw new OfficeFileError('not a zip');
    });
    await convertFileReporting('notes.docx', Buffer.from('text'), unusedDecoder);
    expect(reportMock).not.toHaveBeenCalled();
  });

  it('reports a picture thread that failed by its outcome and error class, and still returns the card', async () => {
    const failing: PictureDecoder = () => Promise.reject(new PictureThreadError('failed', 'RangeError'));
    const converted = await convertFileReporting('Family photo.heic', Buffer.from('heic'), failing);
    expect(converted.kind).toBe('image');
    expect(converted.files.map((file) => file.path)).toEqual(['Family photo.heic', 'index.html']);
    expect(reportMock).toHaveBeenCalledTimes(1);
    expect(reportMock.mock.calls[0][1]).toEqual({ tags: { file_kind: 'heic', thread_outcome: 'failed', thread_error: 'RangeError' } });
  });

  it('does not report a picture the decoder cannot read', async () => {
    const unreadable: PictureDecoder = () => Promise.reject(new PictureFileError('damaged'));
    const converted = await convertFileReporting('Damaged photo.heic', Buffer.from('heic'), unreadable);
    expect(converted.kind).toBe('image');
    expect(reportMock).not.toHaveBeenCalled();
  });
});
