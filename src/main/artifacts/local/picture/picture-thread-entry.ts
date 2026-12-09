/**
 * The picture thread: a `worker_threads` Worker that turns one TIFF or HEIC
 * into the PNG the viewer shows, then ends. Main starts one per picture
 * (`picture-thread-client.ts`), so a decode never holds main's event loop and
 * libheif's WebAssembly heap is gone with the thread.
 *
 * Bundled by esbuild as its own entry (`.vite/build/artifact-picture-thread.js`,
 * unpacked in a packaged build). libheif-js stays external and loads from the
 * unpacked node_modules beside it.
 */

import { parentPort, workerData } from 'node:worker_threads';
import { pictureToPng } from './picture-decode';
import { PictureFileError } from './picture-formats';
import type { PictureThreadReply, PictureThreadRequest } from './picture-thread-protocol';

function reply(message: PictureThreadReply): void {
  parentPort?.postMessage(message);
}

async function run(request: PictureThreadRequest): Promise<void> {
  try {
    const picture = await pictureToPng(request.format, request.bytes);
    reply({ type: 'picture', png: new Uint8Array(picture.png.buffer, picture.png.byteOffset, picture.png.byteLength), width: picture.width, height: picture.height });
  } catch (error) {
    // report-ok: a thread never reports (error-reporting.md); it relays the class name and main reports it
    if (error instanceof PictureFileError) reply({ type: 'unreadable' });
    else reply({ type: 'failed', errorName: error instanceof Error ? error.name : 'Error' });
  }
}

void run(workerData as PictureThreadRequest);
