import { INTERNAL_MARKER } from "./messages";

export type HtmlFramePlatform = "ios" | "android" | "web";

// Runs right after the storage stand-in (see withPreviewCsp), on every platform. Written as ES5-ish
// text because it is inlined into the document the page loads, not bundled. It must never contain a
// closing script tag.
//
// Native: a WebView page is the top window, so `window.parent` is itself. The shim replaces
// `parent` with an object whose postMessage reaches `ReactNativeWebView.postMessage`, and
// `__paseoHtmlFrameReceive` turns host text into a `message` event whose `source` is that same
// object. That makes `event.source === window.parent` true, which the MCP Apps SDK transport checks.
const SOURCE = `(function () {
  var MARKER = __MARKER__;
  var PLATFORM = __PLATFORM__;
  var TOKEN = __TOKEN__;
  var root = document.documentElement;
  root.dataset.paseoPlatform = PLATFORM;

  var send;
  if (PLATFORM === "web") {
    send = function (value) { window.parent.postMessage(value, "*"); };
  } else {
    var hostParent = {
      postMessage: function (value) {
        var text;
        try { text = JSON.stringify(value); } catch (e) { return; }
        if (typeof text !== "string") return;
        var bridge = window.ReactNativeWebView;
        if (bridge && typeof bridge.postMessage === "function") bridge.postMessage(text);
      }
    };
    try {
      Object.defineProperty(window, "parent", { value: hostParent, configurable: true });
    } catch (e) {}
    try {
      Object.defineProperty(window, "__paseoHtmlFrameReceive", {
        configurable: true,
        value: function (text) {
          var data;
          try { data = JSON.parse(text); } catch (e) { return; }
          var event = new MessageEvent("message", { data: data });
          try { Object.defineProperty(event, "source", { value: hostParent }); } catch (e) {}
          window.dispatchEvent(event);
        }
      });
    } catch (e) {}
    send = function (value) { hostParent.postMessage(value); };
  }

  function internal(message) {
    var envelope = {};
    envelope[MARKER] = message;
    send(envelope);
  }

  try { window.open = function () { return null; }; } catch (e) {}

  // The host refuses every navigation after the first load; swallowing the click here also keeps
  // an in-page "#anchor" from resolving against the embedding page's URL on web.
  document.addEventListener("click", function (event) {
    var node = event.target;
    if (node && node.nodeType !== 1) node = node.parentNode;
    while (node && node.nodeType === 1) {
      var name = (node.localName || node.tagName || "").toLowerCase();
      if (
        (name === "a" || name === "area") &&
        (node.hasAttribute("href") || node.hasAttribute("xlink:href"))
      ) {
        break;
      }
      node = node.parentNode;
    }
    if (!node || node.nodeType !== 1) return;
    event.preventDefault();
    var href = node.getAttribute("href") || node.getAttribute("xlink:href") || "";
    if (href.charAt(0) !== "#" || href.length < 2) return;
    var id = href.slice(1);
    try { id = decodeURIComponent(id); } catch (e) {}
    var target = document.getElementById(id) || document.getElementsByName(id)[0];
    if (target && target.scrollIntoView) target.scrollIntoView();
  }, true);

  var errors = 0;
  function reportError(message) {
    if (errors >= 20) return;
    errors += 1;
    internal({ type: "error", message: String(message).slice(0, 500) });
  }
  window.addEventListener("error", function (event) {
    var where = event.filename ? " (" + event.lineno + ":" + event.colno + ")" : "";
    reportError(event.message ? event.message + where : "Script error");
  });
  window.addEventListener("unhandledrejection", function (event) {
    var reason = event.reason;
    reportError("Unhandled rejection: " + (reason && reason.message ? reason.message : reason));
  });

  var SKIP_TAGS = { SCRIPT: 1, STYLE: 1, LINK: 1, META: 1, TITLE: 1, TEMPLATE: 1 };
  function px(value) {
    var parsed = parseFloat(value);
    return isFinite(parsed) ? parsed : 0;
  }
  function measureContentHeight() {
    var body = document.body;
    if (!body) return 0;
    var scrollY = window.scrollY || window.pageYOffset || 0;
    var bottom = 0;
    var foundFlow = false;
    if (typeof document.createRange === "function") {
      try {
        var range = document.createRange();
        range.selectNodeContents(body);
        var rangeRect = range.getBoundingClientRect();
        if (rangeRect && rangeRect.height > 0) {
          bottom = Math.max(bottom, rangeRect.bottom + scrollY);
          foundFlow = true;
        }
      } catch (e) {}
    }
    var children = body.children;
    for (var index = 0; index < children.length; index += 1) {
      var child = children[index];
      if (SKIP_TAGS[(child.tagName || "").toUpperCase()]) continue;
      var childRect = child.getBoundingClientRect ? child.getBoundingClientRect() : null;
      if (!childRect || (childRect.width === 0 && childRect.height === 0)) continue;
      foundFlow = true;
      var childStyle = window.getComputedStyle ? window.getComputedStyle(child) : null;
      var marginBottom = childStyle ? px(childStyle.marginBottom) : 0;
      bottom = Math.max(bottom, childRect.bottom + scrollY + marginBottom);
    }
    if (!foundFlow) {
      return Math.ceil(Math.max(root.getBoundingClientRect().height, body.scrollHeight || 0));
    }
    var bodyStyle = window.getComputedStyle ? window.getComputedStyle(body) : null;
    var rootStyle = window.getComputedStyle ? window.getComputedStyle(root) : null;
    var chrome =
      (bodyStyle
        ? px(bodyStyle.paddingBottom) + px(bodyStyle.borderBottomWidth) + px(bodyStyle.marginBottom)
        : 0) +
      (rootStyle
        ? px(rootStyle.paddingBottom) + px(rootStyle.borderBottomWidth)
        : 0);
    return Math.ceil(Math.max(0, bottom + chrome));
  }

  var last = -1;
  var lastWidth = window.innerWidth || 0;
  var lastViewportHeight = window.innerHeight || 0;
  var blockedVh = -1;
  var blockedHeight = -1;
  var probeTimer = null;
  var probeVh = -1;
  var probeHeight = -1;
  var pending = false;

  function clearProbe() {
    if (probeTimer !== null) {
      clearTimeout(probeTimer);
      probeTimer = null;
    }
    probeVh = -1;
    probeHeight = -1;
  }

  function reportHeight(height, vh) {
    lastViewportHeight = vh;
    if (height === last) return;
    last = height;
    internal({ type: "height", height: height });
  }

  function measure() {
    pending = false;
    var width = window.innerWidth || 0;
    var vh = window.innerHeight || 0;
    if (width !== lastWidth) {
      lastWidth = width;
      blockedVh = -1;
      blockedHeight = -1;
      clearProbe();
    }
    var height = measureContentHeight();
    if (vh === blockedVh && Math.abs(height - blockedHeight) <= 2) {
      lastViewportHeight = vh;
      return;
    }
    if (height === last) {
      lastViewportHeight = vh;
      return;
    }
    var dVh = vh - lastViewportHeight;
    var dH = last >= 0 ? height - last : 0;
    if (last >= 0 && dVh > 0 && dH > 0 && Math.abs(dH - dVh) <= 2) {
      // Height grew by the exact viewport change. Hold 40ms without resizing: a running CSS
      // transition or animation keeps changing while vh stays fixed; a 100vh + padding loop stops.
      if (probeTimer !== null && vh === probeVh && Math.abs(height - probeHeight) <= 2) return;
      clearProbe();
      probeVh = vh;
      probeHeight = height;
      probeTimer = setTimeout(function () {
        var candidateVh = probeVh;
        var candidate = probeHeight;
        clearProbe();
        if (typeof window === "undefined") return;
        var currentVh = window.innerHeight || 0;
        var remeasured = measureContentHeight();
        if (currentVh === candidateVh && Math.abs(remeasured - candidate) <= 2) {
          blockedVh = currentVh;
          blockedHeight = remeasured;
          lastViewportHeight = currentVh;
          return;
        }
        blockedVh = -1;
        blockedHeight = -1;
        reportHeight(remeasured, currentVh);
      }, 40);
      return;
    }
    clearProbe();
    blockedVh = -1;
    blockedHeight = -1;
    reportHeight(height, vh);
  }
  function schedule() {
    if (pending || typeof window === "undefined") return;
    pending = true;
    if (window.requestAnimationFrame) window.requestAnimationFrame(measure);
    else setTimeout(measure, 16);
  }
  function observe() {
    var observedChildren = [];
    var resizeObserver = null;
    function syncBodyChildren() {
      if (!resizeObserver || !document.body) return;
      var next = [];
      var children = document.body.children;
      for (var index = 0; index < children.length; index += 1) {
        var child = children[index];
        if (SKIP_TAGS[(child.tagName || "").toUpperCase()]) continue;
        next.push(child);
        if (observedChildren.indexOf(child) === -1) resizeObserver.observe(child);
      }
      for (var oldIndex = 0; oldIndex < observedChildren.length; oldIndex += 1) {
        var oldChild = observedChildren[oldIndex];
        if (next.indexOf(oldChild) === -1) resizeObserver.unobserve(oldChild);
      }
      observedChildren = next;
    }
    if (typeof ResizeObserver === "function") {
      resizeObserver = new ResizeObserver(schedule);
      resizeObserver.observe(root);
      if (document.body) {
        resizeObserver.observe(document.body);
        syncBodyChildren();
      }
    }
    if (typeof MutationObserver === "function" && document.body) {
      var mutations = new MutationObserver(function (records) {
        for (var i = 0; i < records.length; i += 1) {
          if (records[i].type === "childList" && records[i].target === document.body) {
            syncBodyChildren();
            break;
          }
        }
        schedule();
      });
      mutations.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        characterData: true
      });
    }
    var motionStarts = typeof WeakMap === "function" ? new WeakMap() : null;
    function measureTargetSpan(target) {
      if (!target || typeof target.getBoundingClientRect !== "function") return null;
      var rect = target.getBoundingClientRect();
      var style = window.getComputedStyle ? window.getComputedStyle(target) : null;
      return rect.height + (style ? px(style.marginTop) + px(style.marginBottom) : 0);
    }
    function onMotionStart(event) {
      if (!motionStarts || !event || !event.target || typeof event.target !== "object") return;
      if (motionStarts.has(event.target)) return;
      var targetSpan = measureTargetSpan(event.target);
      if (targetSpan === null) return;
      motionStarts.set(event.target, {
        docHeight: measureContentHeight(),
        targetSpan: targetSpan
      });
    }
    function onMotionCancel(event) {
      if (!motionStarts || !event || !event.target || typeof event.target !== "object") return;
      motionStarts.delete(event.target);
    }
    function onMotionEnd(event) {
      if (typeof window === "undefined") return;
      var target = event && event.target && typeof event.target === "object" ? event.target : null;
      var start = motionStarts && target ? motionStarts.get(target) : null;
      if (motionStarts && target) motionStarts.delete(target);
      if (start) {
        var currentDocHeight = measureContentHeight();
        var currentTargetSpan = measureTargetSpan(target);
        if (
          currentTargetSpan !== null &&
          Math.abs(currentTargetSpan - start.targetSpan) > 0.5 &&
          Math.abs(currentDocHeight - start.docHeight) > 1
        ) {
          clearProbe();
          blockedVh = -1;
          blockedHeight = -1;
          reportHeight(currentDocHeight, window.innerHeight || 0);
          return;
        }
      }
      schedule();
    }
    document.addEventListener("transitionrun", onMotionStart, true);
    document.addEventListener("transitionstart", onMotionStart, true);
    document.addEventListener("animationstart", onMotionStart, true);
    document.addEventListener("transitioncancel", onMotionCancel, true);
    document.addEventListener("animationcancel", onMotionCancel, true);
    document.addEventListener("transitionend", onMotionEnd, true);
    document.addEventListener("animationend", onMotionEnd, true);
    schedule();
  }

  var readySent = false;
  function signalReady() {
    if (readySent || !TOKEN) return;
    readySent = true;
    internal({ type: "ready", token: TOKEN });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", observe);
  } else {
    observe();
  }
  if (document.readyState === "complete") {
    signalReady();
  }
  window.addEventListener("load", function () {
    signalReady();
    schedule();
  });
})();`;

export function htmlFrameBootstrap(platform: HtmlFramePlatform, token = ""): string {
  const script = SOURCE.replace("__MARKER__", JSON.stringify(INTERNAL_MARKER))
    .replace("__PLATFORM__", JSON.stringify(platform))
    .replace("__TOKEN__", JSON.stringify(token));
  return `<script>${script}</script>`;
}

/** The script body alone, for tests that evaluate it in a DOM. */
export function htmlFrameBootstrapSource(platform: HtmlFramePlatform, token = ""): string {
  return htmlFrameBootstrap(platform, token).slice("<script>".length, -"</script>".length);
}
