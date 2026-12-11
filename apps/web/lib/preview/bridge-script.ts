/**
 * Source of the inspector bridge injected into proxied preview HTML.
 * Posts events to `window.parent` using the `entry-preview` channel and
 * listens for `pick` commands from the parent to run the element picker.
 */
export const PREVIEW_BRIDGE_SOURCE = `(function () {
  if (window.__entryPreviewBridge) return;
  window.__entryPreviewBridge = true;
  var CH = "entry-preview";
  function post(msg) {
    try { msg.channel = CH; window.parent.postMessage(msg, "*"); } catch (e) {}
  }
  function str(v) {
    if (typeof v === "string") return v;
    if (v instanceof Error) return v.stack || v.message;
    try { return JSON.stringify(v); } catch (e) { return String(v); }
  }
  ["log", "info", "warn", "error", "debug"].forEach(function (level) {
    var orig = console[level];
    console[level] = function () {
      var args = Array.prototype.slice.call(arguments).map(str).join(" ");
      post({ type: "console", level: level, text: args.slice(0, 4000), at: Date.now() });
      return orig.apply(console, arguments);
    };
  });
  window.addEventListener("error", function (e) {
    post({ type: "error", text: String(e.message || "Error") + (e.filename ? " (" + e.filename + ":" + e.lineno + ")" : ""), at: Date.now() });
  });
  window.addEventListener("unhandledrejection", function (e) {
    post({ type: "error", text: "Unhandled rejection: " + str(e.reason), at: Date.now() });
  });
  var origFetch = window.fetch;
  if (origFetch) {
    window.fetch = function (input, init) {
      var started = Date.now();
      var method = (init && init.method) || (input && input.method) || "GET";
      var url = typeof input === "string" ? input : (input && input.url) || String(input);
      return origFetch.apply(this, arguments).then(function (res) {
        post({ type: "network", method: method, url: url, status: res.status, ms: Date.now() - started, at: Date.now() });
        return res;
      }, function (err) {
        post({ type: "network", method: method, url: url, status: 0, ms: Date.now() - started, at: Date.now(), failed: true });
        throw err;
      });
    };
  }
  var XHR = window.XMLHttpRequest;
  if (XHR) {
    var open = XHR.prototype.open;
    var send = XHR.prototype.send;
    XHR.prototype.open = function (method, url) {
      this.__ep = { method: method, url: String(url) };
      return open.apply(this, arguments);
    };
    XHR.prototype.send = function () {
      var x = this; var started = Date.now();
      x.addEventListener("loadend", function () {
        var m = x.__ep || { method: "GET", url: "" };
        post({ type: "network", method: m.method, url: m.url, status: x.status, ms: Date.now() - started, at: Date.now(), failed: x.status === 0 });
      });
      return send.apply(this, arguments);
    };
  }
  document.addEventListener("click", function (e) {
    if (picking) return;
    var a = e.target && e.target.closest && e.target.closest("a[href]");
    if (!a || e.defaultPrevented || e.metaKey || e.ctrlKey || a.target === "_blank") return;
    var href = a.getAttribute("href") || "";
    if (/^(#|javascript:|mailto:|tel:)/i.test(href)) return;
    e.preventDefault();
    post({ type: "navigate", url: a.href });
  }, true);

  function selectorFor(el) {
    if (el.id) return "#" + el.id;
    var parts = [];
    while (el && el.nodeType === 1 && parts.length < 5) {
      var part = el.tagName.toLowerCase();
      if (el.classList && el.classList.length) part += "." + Array.prototype.slice.call(el.classList, 0, 2).join(".");
      var p = el.parentElement;
      if (p) {
        var same = Array.prototype.filter.call(p.children, function (c) { return c.tagName === el.tagName; });
        if (same.length > 1) part += ":nth-of-type(" + (same.indexOf(el) + 1) + ")";
      }
      parts.unshift(part);
      el = p;
    }
    return parts.join(" > ");
  }
  var picking = false; var box = null; var hovered = null;
  function ensureBox() {
    if (box) return box;
    box = document.createElement("div");
    box.style.cssText = "position:fixed;z-index:2147483647;pointer-events:none;border:2px solid #3b82f6;background:rgba(59,130,246,.12);border-radius:2px;transition:all 60ms";
    document.documentElement.appendChild(box);
    return box;
  }
  function onMove(e) {
    hovered = e.target;
    var r = hovered.getBoundingClientRect(); var b = ensureBox();
    b.style.display = "block"; b.style.left = r.left + "px"; b.style.top = r.top + "px";
    b.style.width = r.width + "px"; b.style.height = r.height + "px";
  }
  function onPick(e) {
    e.preventDefault(); e.stopPropagation();
    var el = e.target; var r = el.getBoundingClientRect(); var cs = getComputedStyle(el);
    post({ type: "picked", selector: selectorFor(el), tag: el.tagName.toLowerCase(),
      text: (el.innerText || "").trim().slice(0, 200), html: el.outerHTML.slice(0, 1500),
      rect: { w: Math.round(r.width), h: Math.round(r.height) },
      style: { color: cs.color, background: cs.backgroundColor, font: cs.fontSize + " " + cs.fontFamily.slice(0, 40) } });
    stop();
  }
  function start() {
    picking = true; document.documentElement.style.cursor = "crosshair";
    document.addEventListener("mousemove", onMove, true);
    document.addEventListener("click", onPick, true);
  }
  function stop() {
    picking = false; document.documentElement.style.cursor = "";
    document.removeEventListener("mousemove", onMove, true);
    document.removeEventListener("click", onPick, true);
    if (box) box.style.display = "none";
  }
  window.addEventListener("message", function (e) {
    var d = e.data;
    if (!d || d.channel !== CH + "-cmd") return;
    if (d.type === "pick") { d.on ? start() : stop(); }
  });
  post({ type: "ready", title: document.title, at: Date.now() });
})();`;
