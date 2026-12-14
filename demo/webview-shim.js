/**
 * An iframe standing in for Electron's <webview> tag, for the web build only.
 *
 * The Browser pane renders a <webview> (src/renderer/components/browser/BrowserPane.tsx) and
 * drives it through the methods webview-types.ts declares. Outside Electron the tag is an
 * unknown element: it renders nothing and has none of those methods, so the pane sat on its
 * loading cover forever. This script is the mock of that one Electron surface, the way
 * tests/ui/mock-electron-api.js is the mock of the bridge: it watches for <webview> elements,
 * gives each an iframe and the method set the pane calls, and fires the events the pane waits
 * on (dom-ready, did-navigate, did-stop-loading) as the iframe loads. The renderer is untouched;
 * a custom element cannot do this because `webview` has no hyphen in its name.
 *
 * What the iframe loads is decided by window.__demoGuestPages, built at build time from the
 * sample install: the dev URL a project's tasks open (http://localhost:5173/) maps to a bundled
 * page with that project's own data (demo/README.md, Browser guest), so the address bar shows the
 * desktop's URL and the pane shows that app's page. A URL on this origin is a page the build
 * serves beside the app (the Artifacts view's canvas viewer and a recorded artifact's files, at
 * the URL the mock's localArtifacts.urls answers) and loads as given, query included. Any other
 * URL loads nothing (about:blank), stated rather than spoofed: the pane's own empty state and
 * error paths are the renderer's.
 *
 * executeJavaScript runs the script in the guest's own window, as Electron runs it in the guest's
 * main world, and answers with its completion value (a promise it returns is awaited, as
 * Electron's is). The guest is a same-origin iframe, so the renderer's own scripts run for real:
 * the annotation layer draws its numbered badges on the page, Inspect outlines and picks an
 * element, and Send reads the page's selection. demo/boot.js counts what the guest's own
 * createElement makes as the page's, so its extension sweep leaves those nodes alone.
 *
 * Inert here: capturePage (a blank image at the guest's size, so Send runs) and history
 * (canGoBack is always false). Each is a real method that does less, never a missing one that
 * throws.
 */
(function () {
  'use strict';
  var pages = window.__demoGuestPages || {};
  var nextWebContentsId = 1;

  function guestFor(url) {
    if (!url) return null;
    if (pages[url]) return pages[url];
    // A URL the seed wrote with or without its trailing slash still finds its page.
    var normalized = url.replace(/\/+$/, '') + '/';
    return pages[normalized] || null;
  }

  /**
   * A page this build serves beside the app (the Artifacts view's canvas viewer), opened at its
   * own URL with its query, as main's loopback server serves it to the desktop's <webview>. Only
   * this origin: a URL anywhere else stays about:blank, as above.
   */
  function servedPageFor(url) {
    if (!url) return null;
    try {
      var parsed = new URL(url, location.href);
      return parsed.origin === location.origin ? parsed.href : null;
    } catch (error) {
      return null;
    }
  }

  function fire(node, type) {
    node.dispatchEvent(new Event(type));
  }

  function decorate(node) {
    if (node.__demoWebview) return;
    node.__demoWebview = true;
    var webContentsId = nextWebContentsId++;
    var frame = document.createElement('iframe');
    frame.setAttribute('title', 'Browser pane');
    frame.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;border:0;background:#fff;display:block';
    if (getComputedStyle(node).display === 'inline') node.style.display = 'block';
    node.appendChild(frame);

    var currentUrl = node.getAttribute('src') || '';
    var zoom = 1;
    function applyZoom() {
      frame.style.transformOrigin = '0 0';
      frame.style.transform = 'scale(' + zoom + ')';
      frame.style.width = (100 / zoom) + '%';
      frame.style.height = (100 / zoom) + '%';
    }
    // Calls whose script is still running in the current document. Its realm is torn down on the
    // next load, so a promise it returned never settles; each is answered undefined instead, the
    // "document went away" answer the renderer's callers already read as null.
    var pendingCalls = new Set();
    var guestLoaded = false;
    var loadCount = 0;
    function load(url) {
      currentUrl = url || '';
      guestLoaded = false;
      loadCount += 1;
      var thisLoad = loadCount;
      pendingCalls.forEach(function (settle) { settle(); });
      pendingCalls.clear();
      var guest = guestFor(currentUrl);
      var served = guest ? null : servedPageFor(currentUrl);
      if (viewerStateWatch) { viewerStateWatch.disconnect(); viewerStateWatch = null; }
      frame.removeAttribute('data-demo-viewer-state');
      frame.onload = function () {
        // Extensions inject into every frame, and the guest is a document of its own, so it gets
        // the same opt-outs and sweep as the app (demo/boot.js, Browser extensions). Each load is
        // a new document, which is why this runs here and not once.
        var boot = window.__demoBoot;
        if (boot && typeof boot.shieldGuestDocument === 'function') {
          try { boot.shieldGuestDocument(frame.contentDocument); } catch (error) { console.error('[kangentic-demo] the guest page could not be shielded:', error); }
        }
        // The page draws in the demo's own faces, so it is reported loaded only once they are in
        // (demo/boot.js, dressGuestFonts). A face that fails still lets the page load, drawn in a
        // fallback, with the failure on the console.
        var dress = served ? boot && boot.dressServedPage : boot && boot.dressGuestFonts;
        var fontsIn = typeof dress === 'function'
          ? dress(frame.contentDocument).then(null, function (error) { console.error('[kangentic-demo] the guest page\'s fonts did not load:', error); })
          : Promise.resolve();
        // The viewer says on its root when every board has reported its height. A scene's
        // `ready` is a selector on the app's document, which cannot see into the frame, so the
        // state is copied onto the iframe as it changes.
        if (served) watchViewerState(frame.contentDocument);
        fontsIn.then(function () {
          // A later load replaced this document while its faces loaded: that load reports itself.
          if (thisLoad !== loadCount) return;
          // Set before dom-ready fires: its listeners call executeJavaScript at once.
          guestLoaded = true;
          frame.setAttribute('data-demo-guest-loaded', '');
          fire(node, 'dom-ready');
          fire(node, 'did-navigate');
          fire(node, 'did-stop-loading');
        });
      };
      frame.removeAttribute('data-demo-guest-loaded');
      frame.src = guest || served || 'about:blank';
    }
    var viewerStateWatch = null;
    function watchViewerState(guestDocument) {
      var root = guestDocument && guestDocument.documentElement;
      if (!root) return;
      function copy() {
        var state = root.getAttribute('data-viewer-state');
        if (state) frame.setAttribute('data-demo-viewer-state', state);
        else frame.removeAttribute('data-demo-viewer-state');
      }
      viewerStateWatch = new MutationObserver(copy);
      viewerStateWatch.observe(root, { attributes: true, attributeFilter: ['data-viewer-state'] });
      copy();
    }

    node.getWebContentsId = function () { return webContentsId; };
    node.getURL = function () { return currentUrl; };
    node.isLoading = function () { return false; };
    node.loadURL = function (url) { load(url); return Promise.resolve(); };
    node.reload = function () { load(currentUrl); };
    node.stop = function () {};
    node.canGoBack = function () { return false; };
    node.canGoForward = function () { return false; };
    node.goBack = function () {};
    node.goForward = function () {};
    node.setZoomFactor = function (factor) { zoom = factor; applyZoom(); };
    node.getZoomFactor = function () { return zoom; };
    // An indirect eval in the guest's realm: its completion value is the answer the renderer's
    // scripts give (a Function body would answer undefined), and a throw is a rejection. Before
    // the page has loaded, or between a load starting and its page arriving, there is no guest
    // document to run in, so the call answers undefined, as Electron refuses one before dom-ready.
    node.executeJavaScript = function (code) {
      var guestWindow = frame.contentWindow;
      if (!guestWindow || !guestLoaded) return Promise.resolve(undefined);
      var completion;
      try {
        completion = guestWindow.eval(String(code));
      } catch (error) {
        return Promise.reject(error);
      }
      return new Promise(function (resolve, reject) {
        function settle() { pendingCalls.delete(settle); resolve(undefined); }
        pendingCalls.add(settle);
        Promise.resolve(completion).then(
          function (value) { pendingCalls.delete(settle); resolve(value); },
          function (error) { pendingCalls.delete(settle); reject(error); },
        );
      });
    };
    // Mark mode passes the wheel on as Electron wheel input, whose delta counts the other way
    // from the DOM's. The guest's own window scrolls by it, as Electron's hit-test would scroll
    // the page under a pointer that sits over no nested scroll box.
    node.sendInputEvent = function (event) {
      var guestWindow = frame.contentWindow;
      if (!guestWindow || !guestLoaded || !event || event.type !== 'mouseWheel') return Promise.resolve();
      guestWindow.scrollBy(-(event.deltaX || 0), -(event.deltaY || 0));
      return Promise.resolve();
    };
    node.insertCSS = function () { return Promise.resolve(''); };
    // A blank image at the guest's size: Send composites it and hands it to the mock, which keeps
    // nothing. The screenshot the recorded agent reads was the page rendered by the capture rig.
    node.capturePage = function () {
      var width = Math.max(1, Math.round(frame.clientWidth));
      var height = Math.max(1, Math.round(frame.clientHeight));
      var canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      var dataUrl = canvas.toDataURL('image/png');
      return Promise.resolve({
        toDataURL: function () { return dataUrl; },
        getSize: function () { return { width: width, height: height }; },
      });
    };
    node.getTitle = function () {
      try { return frame.contentDocument ? frame.contentDocument.title : ''; } catch (error) { return ''; }
    };
    node.openDevTools = function () {};
    node.closeDevTools = function () {};
    load(currentUrl);
  }

  function decorateWithin(root) {
    if (root.tagName === 'WEBVIEW') decorate(root);
    if (typeof root.querySelectorAll !== 'function') return;
    var found = root.querySelectorAll('webview');
    for (var index = 0; index < found.length; index++) decorate(found[index]);
  }

  var observer = new MutationObserver(function (mutations) {
    for (var index = 0; index < mutations.length; index++) {
      var added = mutations[index].addedNodes;
      for (var nodeIndex = 0; nodeIndex < added.length; nodeIndex++) {
        if (added[nodeIndex].nodeType === 1) decorateWithin(added[nodeIndex]);
      }
    }
  });
  function start() {
    decorateWithin(document.documentElement);
    observer.observe(document.documentElement, { childList: true, subtree: true });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
})();
