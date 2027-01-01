/**
 * The script every artifact board page carries (#1370). A board is a sandboxed frame with an
 * opaque origin, so the viewer cannot read its height; the board posts it instead, and the
 * viewer takes it only from that board's own frame. It posts the color that fills the page too,
 * for the box behind the board (#1467). Opened on its own (no parent), it does nothing. The
 * loopback server adds it to each HTML file it serves (`artifact-server.ts`), and the web demo's
 * build adds it to the recorded boards it ships (`demo/vite.config.mts`), since a static server
 * adds nothing.
 */
import { MOUSE_BACK_BUTTON } from '../shared/artifacts/artifact-viewer-protocol';

/** `MouseEvent.button` for the middle button, which pans. */
const MOUSE_MIDDLE_BUTTON = 1;
/** `WheelEvent.deltaMode` when a wheel reports lines, and the pixels one line counts as. */
const WHEEL_DELTA_LINE = 1;
const WHEEL_LINE_PIXELS = 16;
/** The longest a board waits for what is arriving before it looks again at what still is. */
const ARRIVAL_CHECK_MS = 1000;
/** How soon a board with no box looks for one again. The wait doubles each time, up to `ARRIVAL_CHECK_MS`. */
const BOX_CHECK_MS = 50;

/** What a click on a live page works, and what takes typing once clicked. */
const CONTROLS = 'a[href],button,input,select,textarea,summary,label,option,[contenteditable]:not([contenteditable=false]),'
  + ['button', 'link', 'tab', 'switch', 'checkbox', 'radio', 'option', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'treeitem', 'slider', 'spinbutton', 'textbox', 'searchbox', 'combobox']
    .map((role) => `[role=${role}]`).join(',');
const FIELDS = `textarea,select,[contenteditable]:not([contenteditable=false]),input${['button', 'checkbox', 'color', 'file', 'image', 'radio', 'range', 'reset', 'submit'].map((type) => `:not([type=${type}])`).join('')}`;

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

/** `value` as a string literal for the inline script. Every string put into the script goes through here. */
function scriptLiteral(value: string): string {
  return JSON.stringify(value).replace(UNSAFE_SCRIPT_CHARACTERS, toUnicodeEscape);
}

/**
 * With Draw or Select on, the live board's shield keeps drags for marks, so the viewer hands the board
 * a click instead (#1538 J1). The board presses what is there as a mouse would, in the order
 * `clickScript` (src/main/artifacts/local/motion-steps.ts) uses, and answers whether it found a
 * control. When it did not, the viewer marks or drops the click. A disabled control takes no click, so
 * it counts as none, and so does its label. Only the page around the board can ask: another frame's
 * message has another source.
 *
 * It answers before it presses, and presses in a task of its own. A handler that runs long would hold
 * the answer back, and the viewer would mark a click the page had taken.
 *
 * Only a field, or the label of one, brings the keyboard into the board. After a button, 1 and 2 still
 * switch tools. A field is answered before it is pressed, and the viewer focuses the frame and asks
 * again. A sandboxed frame that focuses its own field gets keys, but Chromium drops what an IME or the
 * emoji panel commits, and a frame focused after its field blurs that field.
 * A script's focus leaves the caret at a field's start, so it is put where the click was. A script's
 * press is not the user's to Chromium: it opens no native dropdown list and starts no sound.
 */
function livePress(target: string): string {
  return 'const under=(x,y)=>{let found=document.elementFromPoint(x,y);while(found?.shadowRoot){const inner=found.shadowRoot.elementFromPoint(x,y);if(!inner||inner===found)break;found=inner;}return found;};'
    + 'const focused=()=>{let found=document.activeElement;while(found?.shadowRoot?.activeElement)found=found.shadowRoot.activeElement;return found;};'
    + 'const caretTo=(field,x,y)=>{const caret=document.caretPositionFromPoint?.(x,y);if(!caret)return;'
    + 'if(\'selectionStart\' in field){if(caret.offsetNode===field&&field.selectionStart!==null)field.setSelectionRange(caret.offset,caret.offset);}'
    + 'else if(field.isContentEditable&&field.contains(caret.offsetNode))getSelection().collapse(caret.offsetNode,caret.offset);};'
    // `closest` stops at a shadow root, and a button can hold a component that draws in one.
    + 'const nearest=(element,selector)=>{for(let from=element;from;from=from.getRootNode().host){const found=from.closest(selector);if(found)return found;}return null;};'
    + 'const press=({x,y,count,focused:framed},answer)=>{const element=under(x,y);if(!element)return answer(false,false);'
    + `const control=nearest(element,${scriptLiteral(CONTROLS)})||(getComputedStyle(element).cursor==='pointer'?element:null);`
    + 'const labelled=control?.matches(\'label\')?control.control:null;const off=\':disabled,[aria-disabled=true]\';'
    + 'if(!control||control.matches(off)||labelled?.matches(off))return answer(false,false);'
    + `const fields=${scriptLiteral(FIELDS)};const field=nearest(element,fields)||(labelled?.matches(fields)?labelled:null);`
    + 'if(field&&!framed)return answer(true,true);answer(true,false);setTimeout(()=>{'
    + 'const mouseOptions={bubbles:true,cancelable:true,composed:true,view:window,clientX:x,clientY:y,button:0,detail:count};'
    + 'const pointerOptions={...mouseOptions,detail:0,pointerId:1,pointerType:\'mouse\',isPrimary:true};'
    + 'const mouseEventsAllowed=element.dispatchEvent(new PointerEvent(\'pointerdown\',{...pointerOptions,buttons:1}));'
    + 'if(!mouseEventsAllowed||element.dispatchEvent(new MouseEvent(\'mousedown\',{...mouseOptions,buttons:1}))){'
    + 'if(field){field.focus({preventScroll:true});caretTo(field,x,y);}else focused()?.blur?.();}'
    + 'element.dispatchEvent(new PointerEvent(\'pointerup\',pointerOptions));if(mouseEventsAllowed)element.dispatchEvent(new MouseEvent(\'mouseup\',mouseOptions));'
    + 'element.dispatchEvent(new MouseEvent(\'click\',mouseOptions));if(count===2)element.dispatchEvent(new MouseEvent(\'dblclick\',mouseOptions));'
    + '},0);};'
    + 'addEventListener(\'message\',(event)=>{const asked=event.source===window.parent&&event.data?.kngPress;if(!asked)return;event.stopImmediatePropagation();'
    + `if(Date.now()>asked.until)return;press(asked,(found,field)=>window.parent.postMessage({kngPressed:{id:asked.id,found,field}},${target}));});`;
}

/**
 * The script, posting to `origin` only; the demo, whose origin a build cannot know, passes `*`. A
 * published page passes `*` too, with no gestures: it has no canvas to pan, and the browser's own zoom stays.
 */
export function boardHeightReporter(origin: string, options: { gestures: boolean } = { gestures: true }): string {
  const target = scriptLiteral(origin);
  // A live board takes the pointer and the keyboard, so it also hands the
  // canvas what stays the canvas's on a live board (#1370): a middle-button
  // drag pans, Ctrl+wheel zooms, Escape turns a lit tool off or leaves live
  // (once per press, held or not), and the mouse's back button goes back to
  // the overview. A board that forges them moves the view and undoes what
  // Escape undoes there. It never closes a window.
  const gestures = `const send=(gesture)=>window.parent.postMessage({kngGesture:gesture},${target});`
    + `addEventListener('keydown',(event)=>{if(event.key==='Escape'&&!event.isComposing&&!event.repeat)send({kind:'escape'});});`
    + `addEventListener('mouseup',(event)=>{if(event.button!==${MOUSE_BACK_BUTTON})return;event.preventDefault();send({kind:'back'});});`
    + `addEventListener('wheel',(event)=>{if(!(event.ctrlKey||event.metaKey))return;event.preventDefault();send({kind:'zoom',deltaY:event.deltaY*(event.deltaMode===${WHEEL_DELTA_LINE}?${WHEEL_LINE_PIXELS}:1),x:event.clientX,y:event.clientY});},{passive:false});`
    + `let panning=false;addEventListener('pointerdown',(event)=>{if(event.button!==${MOUSE_MIDDLE_BUTTON})return;event.preventDefault();panning=true;try{event.target.setPointerCapture(event.pointerId);}catch{}});`
    + `addEventListener('pointermove',(event)=>{if(!panning)return;send({kind:'pan',dx:event.movementX,dy:event.movementY});});`
    + `const stop=()=>{panning=false;};addEventListener('pointerup',stop);addEventListener('pointercancel',stop);${livePress(target)}`;
  // The height is the lowest bottom of the content, never `scrollHeight`: that
  // is never less than the frame, so a short drawing kept the frame's empty
  // space under it. Every element in the body is read, since an absolutely
  // placed one sits outside the body's box, and the body's own height is not:
  // agents set `body { height: 620px }` above a 300px drawing. Its bottom
  // padding and border stay, so the drawing keeps the margin it was given. A
  // body with nothing measurable in it (a drawing in pseudo-elements) is its
  // own box. The body is watched too, because its content can change inside a
  // frame taller than it, which leaves the root's size alone.
  //
  // An element counts only as far down as the boxes around it let it show
  // (`shownBottom`): a screenshot cropped by an `overflow: hidden` box put its
  // hidden part under the board as empty space. An inline box and a table's rows
  // and columns crop nothing, whatever their `overflow`. An absolute or fixed
  // element is cropped only by a box it is placed in: for a fixed one, that takes
  // a transform or another property that holds it.
  //
  // Only an element lower than the lowest so far is checked, and `boxOf` reads
  // each box around it once a measure, so a long list in a scrolling box does not
  // read the same boxes again for every row.
  const boxOf = 'const boxOf=(element,boxes)=>{let box=boxes.get(element);if(box)return box;const style=getComputedStyle(element);'
    + 'const holds=[style.transform,style.translate,style.rotate,style.scale,style.filter,style.backdropFilter,style.perspective].some((value)=>value&&value!==\'none\')'
    + '||/paint|layout|strict|content/.test(style.contain)||/transform|translate|rotate|scale|filter|perspective|contain/.test(style.willChange);'
    + 'const crops=(style.overflowY!==\'visible\'||/paint|strict|content/.test(style.contain))'
    + '&&!/^(inline|contents|table-(row|column)(-group)?|table-(header|footer)-group)$/.test(style.display);'
    + 'box={position:style.position,holds,edge:crops?element.getBoundingClientRect().bottom:Infinity};'
    + 'boxes.set(element,box);return box;};';
  const shownBottom = 'const shownBottom=(element,body,bottom,floor,boxes)=>{let position=boxOf(element,boxes).position;'
    + 'for(let parent=element.parentElement;parent&&parent!==body&&bottom>floor;parent=parent.parentElement){'
    + 'const box=boxOf(parent,boxes);'
    + 'if(!box.holds&&(position===\'fixed\'||(position===\'absolute\'&&box.position===\'static\')))continue;'
    + 'bottom=Math.min(bottom,box.edge);position=box.position;}return bottom;};';
  const measure = boxOf + shownBottom + 'const measure=()=>{const wide=[];const body=document.body;if(!body)return{bottom:document.documentElement.scrollHeight,wide};'
    + 'const widen=(element,box)=>{if(box.top+window.scrollY<=1&&box.left<=1&&box.right>=window.innerWidth-1)wide.push([element,box.bottom+window.scrollY]);};widen(body,body.getBoundingClientRect());'
    + 'const style=getComputedStyle(body);let bottom=-1;const boxes=new Map();'
    + 'for(const element of body.getElementsByTagName(\'*\')){const box=element.getBoundingClientRect();widen(element,box);if(box.height>0&&box.bottom>bottom)bottom=Math.max(bottom,shownBottom(element,body,box.bottom,bottom,boxes));}'
    + 'bottom=bottom<0?body.getBoundingClientRect().bottom:bottom+(parseFloat(style.paddingBottom)||0)+(parseFloat(style.borderBottomWidth)||0);'
    + 'return{bottom:bottom+(parseFloat(style.marginBottom)||0)+window.scrollY,wide};};';
  // The color that fills the page: the opaque background of the last element in the page's order
  // that covers the whole page, since a later one is usually drawn over an earlier one, else the
  // page's own. Null when neither is there, or when a fill leaves part of the page uncovered, and
  // the box behind the board stays white. An image over the color changes nothing: a dot grid on a
  // dark board is still a dark board. `wide` is what `measure` found at the page's top, from one
  // side to the other.
  const fillColor = 'const solid=(element)=>{const color=getComputedStyle(element).backgroundColor||\'\';return color&&!color.startsWith(\'rgba(\')&&!color.includes(\'/\')?color:null;};'
    + 'const fillColor=(height,wide)=>{if(!document.body)return null;for(const [element,bottom] of wide.reverse()){if(bottom<height-1)continue;'
    + 'const color=solid(element);if(color&&element.checkVisibility?.({opacityProperty:true,visibilityProperty:true})!==false)return color;}'
    + 'return solid(document.documentElement)||solid(document.body);};';
  // The first color is always sent, null too: a frame that went to another page still has the last
  // page's color behind it. The height is rounded, never rounded up: Chromium draws an edge on the
  // nearest pixel, so a dark element 905.4px tall ends at 905, and a 906px frame had a white row.
  //
  // Nothing is measured before the page has a box. A board is drawn by a process of its own,
  // where `load` can run before the first layout: the window has its size, every box is 0, and the
  // report of 0 shrank the board. The sizing then stopped wherever the next reports left it, so the
  // same board opened at one height and then another. The first layout measures it, through the
  // observer. Chromium renders no frame for a board out of view, so its observer never runs, and it
  // stayed silent and the canvas never read `laid-out`. A timer runs there, so it looks again on one.
  // A page still loading is not measured empty or without its web font either.
  //
  // A height that changed while the frame kept its own is the content's own change (a font or a
  // picture that loaded), which `acceptBoardHeight` takes as it is. The frame's height is the one
  // its layout used: `innerHeight` can change before `vh` does.
  const post = `let last=-1;let lastColor;let lastFrame=-1;let boxWait=${BOX_CHECK_MS};let boxTimer=0;const lookAgain=()=>{if(last>=0||boxTimer)return;boxTimer=setTimeout(()=>{boxTimer=0;post();},boxWait);boxWait=Math.min(boxWait*2,${ARRIVAL_CHECK_MS});};`
    + `const post=()=>{const frame=(document.scrollingElement||document.documentElement).clientHeight;if(frame===0||document.documentElement.getBoundingClientRect().width===0)return lookAgain();`
    + `const {bottom,wide}=measure();const height=Math.round(bottom);if(document.readyState!=='complete'&&(height===0||document.fonts?.status==='loading'))return;const own=last>=0&&frame===lastFrame;lastFrame=frame;`
    + `if(height!==last){last=height;const message={kngBoardHeight:height};if(own)message.kngOwnChange=true;window.parent.postMessage(message,${target});}`
    + `const color=fillColor(bottom,wide);if(color!==lastColor){lastColor=color;window.parent.postMessage({kngBoardColor:color},${target});}};`;
  // Content that slides or scales into place is first measured on its way, and no box changes size
  // when it arrives, so the page is measured again once all such animations have ended, and not at
  // each one's end: a board takes only so many heights (`MAX_BOARD_HEIGHT_CHANGES`). They are looked
  // for at the load, since one a script starts fires no event, and when a style starts one. One that
  // repeats for good, follows a scroll or has a playback rate of 0 is not waited for. They are
  // looked for again every `ARRIVAL_CHECK_MS`, since one a script pauses on its way never ends. A
  // transition is left out: it is how a hover moves a card, and that must not resize the board.
  //
  // One measure reads every element, so the starts of one frame share one (#1527). A board with 29
  // spinners measured 30 times at its load, 656 ms in one burst, each start reading the same page.
  // The measure runs in a task after the last start of the frame, so it sees what all of them
  // changed. A timer and not an animation frame: a frame out of view runs timers and no frames. At
  // the load, a page with nothing arriving was measured by the load's own post one listener
  // earlier, so only a wait measures again.
  const settled = 'const arriving=(animation)=>!(animation instanceof CSSTransition)&&animation.playState===\'running\'&&animation.playbackRate!==0&&animation.timeline===document.timeline&&animation.effect?.getComputedTiming().endTime!==Infinity;'
    + `let resting=false;const atRest=async(measured)=>{if(resting)return;resting=true;let waited=false;for(let moving;(moving=document.getAnimations().filter(arriving)).length>0;waited=true)await Promise.race([Promise.allSettled(moving.map((animation)=>animation.finished)),new Promise((resolve)=>setTimeout(resolve,${ARRIVAL_CHECK_MS}))]);resting=false;if(waited||!measured)post();};`
    + 'let started=false;addEventListener(\'load\',()=>atRest(true));addEventListener(\'animationstart\',()=>{if(started)return;started=true;setTimeout(()=>{started=false;atRest(false);},0);});';
  // The board says once when it has drawn what it loaded: two frames after `load`, the first one
  // after it has run. The viewer keeps its boards out of sight until each one says so. A page whose
  // script sets its colors at load (a dark theme a kit applies on `DOMContentLoaded`) paints its
  // first frame without them, and a reveal at a guessed time after `load` showed that frame white.
  const painted = `addEventListener('load',()=>requestAnimationFrame(()=>requestAnimationFrame(()=>window.parent.postMessage({kngBoardPainted:true},${target}))));`;
  return `<script>(()=>{if(window.parent===window)return;${measure}${fillColor}${post}const observer=new ResizeObserver(post);observer.observe(document.documentElement);if(document.body)observer.observe(document.body);addEventListener('load',post);addEventListener('resize',post);post();document.fonts?.ready.then(post);${painted}${settled}${options.gestures ? gestures : ''}})();</script>`;
}

/** `html` with `addition` before its last `</body>`, or at its end when it has none. */
export function beforeBodyEnd(html: string, addition: string): string {
  // Matched on the text itself: toLowerCase() can change a string's length
  // (a dotted capital I becomes two code units), which moved the index.
  let bodyEnd = -1;
  for (const match of html.matchAll(/<\/body>/gi)) bodyEnd = match.index;
  return bodyEnd === -1 ? `${html}${addition}` : `${html.slice(0, bodyEnd)}${addition}${html.slice(bodyEnd)}`;
}
