/**
 * The script every artifact board page carries (#1370). A board is a sandboxed frame with an
 * opaque origin, so the viewer cannot read its height; the board posts it instead, and the
 * viewer takes it only from that board's own frame. Opened on its own (no parent), it does
 * nothing. The loopback server adds it to each HTML file it serves (`artifact-server.ts`), and
 * the web demo's build adds it to the recorded boards it ships (`demo/vite.config.mts`), since a
 * static server adds nothing.
 */
import { MOUSE_BACK_BUTTON } from '../shared/artifacts/artifact-viewer-protocol';

/** `MouseEvent.button` for the middle button, which pans. */
const MOUSE_MIDDLE_BUTTON = 1;
/** `WheelEvent.deltaMode` when a wheel reports lines, and the pixels one line counts as. */
const WHEEL_DELTA_LINE = 1;
const WHEEL_LINE_PIXELS = 16;

/**
 * The characters that matter inside an inline script. After JSON.stringify only `<` and `>`
 * (a `</script>` would end the script) and the two line separators can still match. The
 * controls stay in the class because it is CodeQL's documented sanitizer
 * (`js/bad-code-sanitization`), and a shorter class may not close the alert.
 */
const UNSAFE_SCRIPT_CHARACTERS = /[<>\b\f\n\r\t\0\u2028\u2029]/g;

function toUnicodeEscape(character: string): string {
  return `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`;
}

/** The script, posting to `origin` only; the demo, whose origin a build cannot know, passes `*`. */
export function boardHeightReporter(origin: string): string {
  const target = JSON.stringify(origin).replace(UNSAFE_SCRIPT_CHARACTERS, toUnicodeEscape);
  // A live board takes the pointer and the keyboard, so it also hands the
  // canvas what stays the canvas's on a live board (#1370): a middle-button
  // drag pans, Ctrl+wheel zooms, Escape leaves live, and the mouse's back
  // button goes back to the overview. A board that forges them moves only the view.
  const gestures = `const send=(gesture)=>window.parent.postMessage({kngGesture:gesture},${target});`
    + `addEventListener('keydown',(event)=>{if(event.key==='Escape'&&!event.isComposing)send({kind:'escape'});});`
    + `addEventListener('mouseup',(event)=>{if(event.button!==${MOUSE_BACK_BUTTON})return;event.preventDefault();send({kind:'back'});});`
    + `addEventListener('wheel',(event)=>{if(!(event.ctrlKey||event.metaKey))return;event.preventDefault();send({kind:'zoom',deltaY:event.deltaY*(event.deltaMode===${WHEEL_DELTA_LINE}?${WHEEL_LINE_PIXELS}:1),x:event.clientX,y:event.clientY});},{passive:false});`
    + `let panning=false;addEventListener('pointerdown',(event)=>{if(event.button!==${MOUSE_MIDDLE_BUTTON})return;event.preventDefault();panning=true;try{event.target.setPointerCapture(event.pointerId);}catch{}});`
    + `addEventListener('pointermove',(event)=>{if(!panning)return;send({kind:'pan',dx:event.movementX,dy:event.movementY});});`
    + `const stop=()=>{panning=false;};addEventListener('pointerup',stop);addEventListener('pointercancel',stop);`;
  // The height is the lowest bottom of the content, never `scrollHeight`: that
  // is never less than the frame, so a short drawing kept the frame's empty
  // space under it. Every element in the body is read, since an absolutely
  // placed one sits outside the body's box, and the body's own height is not:
  // agents set `body { height: 620px }` above a 300px drawing. Its bottom
  // padding and border stay, so the drawing keeps the margin it was given. A
  // body with nothing measurable in it (a drawing in pseudo-elements) is its
  // own box. The body is watched too, because its content can change inside a
  // frame taller than it, which leaves the root's size alone. An element counts
  // only as far down as the boxes around it let it show: a screenshot cropped by
  // an `overflow: hidden` box put its hidden part under the board as empty space.
  // An absolutely placed one is not clipped by a box it is not placed in. Only an
  // element lower than the lowest so far is checked, and only up to the box that
  // crops it, so a long list in a scrolling box costs a few reads a row.
  const shownBottom = 'const shownBottom=(element,body,bottom,floor)=>{let position=getComputedStyle(element).position;'
    + 'for(let parent=element.parentElement;parent&&parent!==body&&bottom>floor&&position!==\'fixed\';parent=parent.parentElement){'
    + 'const style=getComputedStyle(parent);if(position===\'absolute\'&&style.position===\'static\'&&style.transform===\'none\')continue;'
    + 'if(style.overflowY!==\'visible\')bottom=Math.min(bottom,parent.getBoundingClientRect().bottom);position=style.position;}return bottom;};';
  const measure = shownBottom + 'const measure=()=>{const body=document.body;if(!body)return document.documentElement.scrollHeight;'
    + 'const style=getComputedStyle(body);let bottom=-1;'
    + 'for(const element of body.getElementsByTagName(\'*\')){const box=element.getBoundingClientRect();if(box.height>0&&box.bottom>bottom)bottom=Math.max(bottom,shownBottom(element,body,box.bottom,bottom));}'
    + 'bottom=bottom<0?body.getBoundingClientRect().bottom:bottom+(parseFloat(style.paddingBottom)||0)+(parseFloat(style.borderBottomWidth)||0);'
    + 'return bottom+(parseFloat(style.marginBottom)||0)+window.scrollY;};';
  return `<script>(()=>{if(window.parent===window)return;${measure}let last=-1;const post=()=>{const height=Math.ceil(measure());if(height!==last){last=height;window.parent.postMessage({kngBoardHeight:height},${target});}};const observer=new ResizeObserver(post);observer.observe(document.documentElement);if(document.body)observer.observe(document.body);addEventListener('load',post);post();${gestures}})();</script>`;
}

/** `html` with `addition` before its last `</body>`, or at its end when it has none. */
export function beforeBodyEnd(html: string, addition: string): string {
  // Matched on the text itself: toLowerCase() can change a string's length
  // (a dotted capital I becomes two code units), which moved the index.
  let bodyEnd = -1;
  for (const match of html.matchAll(/<\/body>/gi)) bodyEnd = match.index;
  return bodyEnd === -1 ? `${html}${addition}` : `${html.slice(0, bodyEnd)}${addition}${html.slice(bodyEnd)}`;
}
