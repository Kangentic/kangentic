/**
 * A page read as it stands and saved as one HTML file: the script that runs in the
 * page, and the images main fetches for it. Used for a link's page
 * (`artifact-originals.ts`), each board of a claude.ai canvas
 * (`claude-canvas-original.ts`) and the page in a Browser pane (`pane-original.ts`).
 *
 * Nothing here loads Electron, so a browser test can run the real script.
 */

import type { Session, WebFrameMain } from 'electron';

const MAX_SNAPSHOT_IMAGES = 80;
const MAX_SNAPSHOT_IMAGE_BYTES = 30 * 1024 * 1024;
/** How long one image may take, so a page whose image never answers still saves. */
const SNAPSHOT_IMAGE_TIMEOUT_MS = 10_000;
/** How many of a page's images are asked for at once. */
const SNAPSHOT_IMAGE_FETCHES = 6;
/** A media type with no character that would end the quoted attribute it is written into. */
const PLAIN_MEDIA_TYPE = /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/i;

/**
 * Runs in the page being saved: its HTML with scripts dropped, its stylesheets
 * inlined, every canvas made an image, and each image's address replaced by a
 * token main fills with the image's bytes. What a frame embeds is another page and
 * is not copied, so each frame a person could see becomes a box its size that says
 * so and names the site, never a gap. Kangentic's own marks on
 * a page open in a Browser pane are left out (`ANNOTATION_LAYER_HOST_ATTRIBUTE`,
 * `MARK_OUTLINE_ATTRIBUTE` in the renderer's Browser pane).
 */
export const SERIALIZE_PAGE_SCRIPT = `(async () => {
  const absolute = (value) => { try { return new URL(value, document.baseURI).href; } catch { return null; } };
  const styles = [];
  for (const sheet of Array.from(document.styleSheets)) {
    try { styles.push(Array.from(sheet.cssRules).map((rule) => rule.cssText).join('\\n')); }
    catch { if (sheet.href) { try { const response = await fetch(sheet.href); if (response.ok) styles.push(await response.text()); } catch {} } }
  }
  const liveCanvases = Array.from(document.querySelectorAll('canvas'));
  const liveFields = Array.from(document.querySelectorAll('input, textarea, select'));
  const liveFrames = Array.from(document.querySelectorAll('iframe, frame, object, embed'));
  const clone = document.documentElement.cloneNode(true);
  // Listed before any is replaced: an object holds its fallback, so taking one out would shift the pairs after it.
  const clonedCanvases = Array.from(clone.querySelectorAll('canvas'));
  const clonedFields = Array.from(clone.querySelectorAll('input, textarea, select'));
  Array.from(clone.querySelectorAll('iframe, frame, object, embed')).forEach((node, index) => {
    const live = liveFrames[index];
    const place = live ? live.getBoundingClientRect() : null;
    const seen = live && live.clientWidth > 1 && live.clientHeight > 1 && place.right + scrollX > 0 && place.bottom + scrollY > 0
      && live.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    if (!seen) { node.remove(); return; }
    const address = live.getAttribute('src') || live.getAttribute('data');
    let host = '';
    try { const url = new URL(address, document.baseURI); if (address && /^https?:$/.test(url.protocol)) host = url.hostname; } catch {}
    const computed = getComputedStyle(live);
    const box = document.createElement('div');
    box.setAttribute('data-kangentic-left-out', '');
    for (const name of ['position', 'top', 'left', 'margin', 'float', 'z-index', 'transform', 'vertical-align']) box.style.setProperty(name, computed.getPropertyValue(name));
    box.style.cssText += ';box-sizing:border-box;flex:none;overflow:hidden;align-items:center;justify-content:center;text-align:center;padding:4px;'
      + 'border:1px dashed #8c959f;background:#f6f8fa;color:#57606a;font:13px/1.4 system-ui,sans-serif;'
      + 'display:' + (computed.display.startsWith('inline') ? 'inline-flex' : 'flex') + ';width:' + live.offsetWidth + 'px;height:' + live.offsetHeight + 'px';
    box.textContent = 'Embedded content was not copied' + (host ? ' (' + host + ')' : '');
    node.replaceWith(box);
  });
  const frameset = clone.querySelector('frameset');
  if (frameset) {
    const body = document.createElement('body');
    body.append(...frameset.querySelectorAll('[data-kangentic-left-out]'));
    frameset.replaceWith(body);
  }
  clonedCanvases.forEach((node, index) => {
    const live = liveCanvases[index];
    try {
      const image = document.createElement('img');
      image.src = live.toDataURL();
      image.width = live.width; image.height = live.height;
      image.setAttribute('style', node.getAttribute('style') || '');
      image.className = node.className;
      node.replaceWith(image);
    } catch { node.remove(); }
  });
  clonedFields.forEach((node, index) => {
    const live = liveFields[index];
    if (!live) return;
    if (node.tagName === 'TEXTAREA') node.textContent = live.value;
    else if (node.tagName === 'SELECT') Array.from(node.options).forEach((option, optionIndex) => { if (optionIndex === live.selectedIndex) option.setAttribute('selected', ''); else option.removeAttribute('selected'); });
    else if (live.type === 'checkbox' || live.type === 'radio') { if (live.checked) node.setAttribute('checked', ''); else node.removeAttribute('checked'); }
    else node.setAttribute('value', live.value);
  });
  clone.querySelectorAll('[data-kangentic-annotations], [data-kangentic-inspector]').forEach((node) => node.remove());
  clone.querySelectorAll('script, noscript, style, link[rel~="stylesheet"], link[rel~="preload"], link[rel~="modulepreload"], link[rel~="prefetch"], base, meta[http-equiv]').forEach((node) => node.remove());
  clone.querySelectorAll('*').forEach((node) => { for (const attribute of Array.from(node.attributes)) { if (/^on/i.test(attribute.name)) node.removeAttribute(attribute.name); } });
  const images = [];
  clone.querySelectorAll('img, source').forEach((node) => {
    const source = node.getAttribute('src');
    const address = source ? absolute(source) : null;
    node.removeAttribute('srcset'); node.removeAttribute('loading');
    if (!address || address.startsWith('data:')) return;
    node.setAttribute('src', 'kng-image-' + images.length);
    images.push(address);
  });
  let head = clone.querySelector('head');
  if (!head) { head = document.createElement('head'); clone.insertBefore(head, clone.firstChild); }
  const charset = document.createElement('meta'); charset.setAttribute('charset', 'utf-8'); head.insertBefore(charset, head.firstChild);
  const style = document.createElement('style'); style.textContent = styles.join('\\n'); head.appendChild(style);
  return { html: '<!doctype html>\\n' + clone.outerHTML, images, title: document.title || '', width: window.innerWidth };
})()`;

export interface SerializedPage {
  html: string;
  images: string[];
  title: string;
  /** The page's width in CSS pixels when it was read. */
  width: number;
}

export function isSerializedPage(value: unknown): value is SerializedPage {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.html === 'string' && typeof candidate.title === 'string' && typeof candidate.width === 'number'
    && Array.isArray(candidate.images) && candidate.images.every((entry) => typeof entry === 'string');
}

/** Each image the page drew, fetched through the page's own jar, as a data URL in place of its token. */
export async function inlineImages(session: Session, page: SerializedPage): Promise<string> {
  const addresses = page.images.slice(0, MAX_SNAPSHOT_IMAGES);
  const replacements = addresses.map(() => '');
  let total = 0;
  let nextIndex = 0;
  // A few at a time: one after another, a page of slow images took each one's whole timeout in turn.
  const fetchRemaining = async (): Promise<void> => {
    while (nextIndex < addresses.length) {
      const index = nextIndex;
      nextIndex += 1;
      const address = addresses[index];
      // A `file:` or `blob:` address is nothing the jar can fetch, and reading a file of this computer into a page is not its business.
      if (!/^https?:/i.test(address) || total >= MAX_SNAPSHOT_IMAGE_BYTES) continue;
      try {
        const response = await session.fetch(address, { signal: AbortSignal.timeout(SNAPSHOT_IMAGE_TIMEOUT_MS) });
        if (!response.ok) continue;
        const bytes = Buffer.from(await response.arrayBuffer());
        total += bytes.length;
        if (total > MAX_SNAPSHOT_IMAGE_BYTES) continue;
        // The type is written inside a quoted attribute, so a header that is not a plain media type is not copied.
        const declared = (response.headers.get('content-type') ?? '').split(';')[0].trim();
        const type = PLAIN_MEDIA_TYPE.test(declared) ? declared : 'image/png';
        replacements[index] = `data:${type};base64,${bytes.toString('base64')}`;
      } catch {
        // report-ok: an image the page could not give back stays blank in the saved still
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(SNAPSHOT_IMAGE_FETCHES, addresses.length) }, fetchRemaining));
  // One pass over the page. A token past the image cap, or one whose image did not come back, is left blank.
  return page.html.replace(/"kng-image-(\d+)"/g, (token, written: string) => {
    const index = Number(written);
    return index < page.images.length ? `"${replacements[index] ?? ''}"` : token;
  });
}

/** One frame's page as a whole HTML file, its images inside it. */
export async function savedFrame(session: Session, frame: WebFrameMain): Promise<{ title: string; html: string }> {
  const result: unknown = await frame.executeJavaScript(SERIALIZE_PAGE_SCRIPT);
  if (!isSerializedPage(result)) throw new Error('The page serializer returned no page');
  return { title: result.title, html: await inlineImages(session, result) };
}
