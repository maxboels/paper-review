// paper_review inside an HTML document under review. The server adds this script at the end of the page's body and
// serves the page sandboxed: the page's own scripts run, but in an origin of their own, with no way to the app, its
// token or its storage. This script talks to the app (the parent window) by postMessage only: it reports selections,
// clicks on highlights, the app's shortcut keys, links and where the reader is, and it finds each comment's quote in
// the page and highlights it with the CSS Custom Highlight API, which leaves the page's own elements untouched.
//
// Export PDF loads the page on its own, with window.paperReviewPrint (the comments) set by the server: it is then laid
// out for printing instead (printView, below).
(() => {
  const PRINT = window.parent === window ? window.paperReviewPrint : null;
  if ((window.parent === window && !PRINT) || !document.body) return;  // opened on its own: nothing to report to
  const post = (m) => parent.postMessage({ paperReview: 1, ...m }, "*");

  // ------------------------------------------------------------------------------------------------ the page's text
  // As in app.js: compared without whitespace or hyphens, case-folded and NFKC-normalised.
  const DROP = /[\s\-­‐‑]/;
  const ASCII = /^[\x00-\x7f]*$/;
  function compact(str) {  // by UTF-16 unit, as the index is built, so that positions agree
    let s = "";
    for (let i = 0; i < (str || "").length; i++) if (!DROP.test(str[i])) s += str[i].normalize("NFKC").toLowerCase();
    return s;
  }
  const SKIP = new Set(["script", "style", "noscript", "template", "textarea"]);
  // I.s: the compacted text of the page; I.node[k], I.off[k]: the text node and offset its k-th character came from;
  // I.start: a text node's first position in I.s; I.heads: the page's headings, in order.
  let I = null;
  function buildIndex() {
    const w = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => n.nodeType === 3 ? NodeFilter.FILTER_ACCEPT
        : SKIP.has(n.localName) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP });
    const parts = [], node = [], off = [], start = new Map();
    let len = 0;
    for (let n; (n = w.nextNode()); ) {
      const t = n.data, ascii = ASCII.test(t);
      let piece = "";
      for (let i = 0; i < t.length; i++) {
        const ch = t[i];
        if (DROP.test(ch)) continue;
        const c = ascii ? ch.toLowerCase() : ch.normalize("NFKC").toLowerCase();
        for (let k = 0; k < c.length; k++) { node.push(n); off.push(i); }
        piece += c;
      }
      if (piece) { start.set(n, len); parts.push(piece); len += piece.length; }
    }
    I = { s: parts.join(""), node, off, start, heads: [...document.querySelectorAll("h1, h2, h3, h4")], vis: null };
  }

  function rangeOf(a, b) {
    const r = document.createRange();
    r.setStart(I.node[a], I.off[a]);
    r.setEnd(I.node[b - 1], I.off[b - 1] + 1);
    return r;
  }

  // The position in I.s of a point of the page: of the first indexed character at or after it.
  function posOf(node, offset) {
    if (!node) return null;
    if (node.nodeType === 3 && I.start.has(node)) return I.start.get(node) + compact(node.data.slice(0, offset)).length;
    let n = node.nodeType === 3 ? node : node.childNodes[offset];
    if (!n) {  // after an element's last child: the next node after it
      n = node;
      while (n && !n.nextSibling) n = n.parentNode;
      n = n?.nextSibling;
      if (!n) return I.s.length;
    }
    const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    w.currentNode = n;
    for (let t = n.nodeType === 3 ? n : w.nextNode(); t; t = w.nextNode()) if (I.start.has(t)) return I.start.get(t);
    return I.s.length;
  }

  // The page's text from position a to b, as read (scripts and styles left out).
  function textOf(a, b) {
    let out = "", node = null, from = 0, to = 0;
    for (let k = Math.max(0, a); k < Math.min(b, I.s.length); k++) {
      if (I.node[k] !== node) {
        if (node) out += node.data.slice(from, to + 1) + " ";
        node = I.node[k];
        from = I.off[k];
      }
      to = I.off[k];
    }
    if (node) out += node.data.slice(from, to + 1);
    return out.replace(/\s+/g, " ").trim();
  }

  const shownEl = (e) => !!e && (e.checkVisibility ? e.checkVisibility() : e.getClientRects().length > 0);
  const elOf = (n) => (n?.nodeType === 3 ? n.parentElement : n);
  const boxes = (r) => [...r.getClientRects()].filter((b) => b.width > 0 && b.height > 0);
  const shown = (r) => shownEl(elOf(r.startContainer)) && boxes(r).length > 0;

  // The heading a point falls under: the last heading before it in the page (with visibleOnly, the last one shown,
  // which leaves out the headings of a hidden tab or route).
  function headingBefore(node, visibleOnly) {
    let hs = I.heads;
    if (visibleOnly) hs = I.vis ||= I.heads.filter(shownEl);
    let lo = 0, hi = hs.length - 1, k = -1;
    while (lo <= hi) {
      const m = (lo + hi) >> 1;
      if (hs[m] === node || hs[m].compareDocumentPosition(node) & (Node.DOCUMENT_POSITION_FOLLOWING | Node.DOCUMENT_POSITION_CONTAINED_BY)) {
        k = m;
        lo = m + 1;
      } else hi = m - 1;
    }
    const h = k >= 0 ? (hs[k].innerText || hs[k].textContent).replace(/\s+/g, " ").trim() : "";  // as shown
    return h.length > 72 ? h.slice(0, 70) + "…" : h;
  }
  const whereOf = (route, head) => [route.replace(/^#/, ""), head].filter(Boolean).join(" · ");

  // -------------------------------------------------------------------------------------------------- the comments
  let comments = [], active = null;
  const anchors = new Map();  // id -> { r: Range, a, exact }

  const commonSuffix = (a, b) => { let k = 0; while (k < a.length && k < b.length && a[a.length - 1 - k] === b[b.length - 1 - k]) k++; return k; };
  const commonPrefix = (a, b) => { let k = 0; while (k < a.length && k < b.length && a[k] === b[k]) k++; return k; };

  // Where a comment's quote is in the page: the occurrence whose surroundings match its prefix and suffix best,
  // one shown on screen before a hidden one; else, when the quote's text changed, its head and tail close together.
  function anchor(c) {
    const q = compact(c.quote);
    if (!q) return null;
    const pre = compact(c.prefix).slice(-40), suf = compact(c.suffix).slice(0, 40);
    let best = null;
    for (let i = I.s.indexOf(q), n = 0; i >= 0 && n < 200; i = I.s.indexOf(q, i + 1), n++) {
      const r = rangeOf(i, i + q.length);
      const sc = commonSuffix(I.s.slice(Math.max(0, i - pre.length), i), pre) +
        commonPrefix(I.s.slice(i + q.length, i + q.length + suf.length), suf) + (shown(r) ? 0.5 : 0);
      if (!best || sc > best.sc) best = { r, a: i, b: i + q.length, exact: true, sc };
    }
    if (best || q.length < 16) return best;
    const k = Math.min(24, Math.floor(q.length / 2));
    const head = q.slice(0, k), tail = q.slice(-k);
    for (let i = I.s.indexOf(head); i >= 0; i = I.s.indexOf(head, i + 1)) {
      const j = I.s.indexOf(tail, i + k);
      if (j >= 0 && j + k - i <= q.length * 1.6 + 20) return { r: rangeOf(i, j + k), a: i, b: j + k, exact: false };
    }
    return null;
  }

  function anchorAll() {
    anchors.clear();
    for (const c of comments) {
      const A = anchor(c);
      if (A) anchors.set(c.id, A);
    }
  }

  function report() {
    const out = {};
    for (const c of comments) {
      const A = anchors.get(c.id);
      if (A) out[c.id] = { exact: A.exact, pos: A.a, where: whereOf(c.hash || "", headingBefore(A.r.startContainer, false)) };
    }
    post({ type: "anchors", anchors: out });
  }

  const HL = window.CSS?.highlights && window.Highlight ? CSS.highlights : null;
  if (HL) {
    const css = new CSSStyleSheet();
    css.replaceSync(`::highlight(pr-mark){background-color:rgba(150,220,120,.38)}
      ::highlight(pr-open){background-color:rgba(255,205,0,.45)}
      ::highlight(pr-done){background-color:rgba(140,150,160,.32)}
      ::highlight(pr-active){background-color:rgba(255,150,0,.6);text-decoration:underline 2px rgba(220,110,0,.95)}
      ::highlight(pr-flash){background-color:rgba(255,110,0,.9)}`);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, css];
  }

  function draw() {
    if (!HL) return;
    const sets = { "pr-mark": new Highlight(), "pr-done": new Highlight(), "pr-open": new Highlight(), "pr-active": new Highlight() };
    Object.values(sets).forEach((h, i) => (h.priority = i));
    for (const c of comments) {
      const A = anchors.get(c.id);
      if (A && c.show) sets[c.mark ? "pr-mark" : c.id === active ? "pr-active" : c.status === "resolved" ? "pr-done" : "pr-open"].add(A.r);
    }
    for (const [k, h] of Object.entries(sets)) HL.set(k, h);
  }

  function flash(r) {
    if (!HL) return;
    const h = new Highlight(r);
    h.priority = 9;
    let n = 0;
    const tick = () => {
      if (n % 2 === 0) HL.set("pr-flash", h); else HL.delete("pr-flash");
      if (++n < 4) setTimeout(tick, 380);
    };
    tick();
  }

  // Bring a comment's passage into view: back to its #route when the page shows another one, open the <details>
  // it is folded in, then scroll it to a third of the height.
  async function reveal(id, fl) {
    active = id;
    const c = comments.find((x) => x.id === id);
    let A = anchors.get(id);
    if (!c || !A) return;
    if (!shown(A.r) && c.hash && c.hash !== location.hash) {
      const changed = new Promise((res) => { addEventListener("hashchange", res, { once: true }); setTimeout(res, 250); });
      location.hash = c.hash;
      await changed;
      await new Promise(requestAnimationFrame);
      I.vis = null;
      anchorAll();
      A = anchors.get(id);
      if (!A) return;
    }
    if (!shown(A.r)) {
      for (let e = elOf(A.r.startContainer); e; e = e.parentElement) if (e.localName === "details" && !e.open) e.open = true;
      await new Promise(requestAnimationFrame);
    }
    draw();
    const b = boxes(A.r)[0];
    if (b) {
      const se = document.scrollingElement || document.documentElement;
      if (se.scrollHeight > se.clientHeight + 1) window.scrollTo({ top: scrollY + b.top - innerHeight / 3, behavior: "smooth" });
      else elOf(A.r.startContainer).scrollIntoView({ block: "center", behavior: "smooth" });
    }
    if (fl) flash(A.r);
    report();
    sendScroll();
  }

  // ------------------------------------------------------------------------------------------- the printed page
  // The sections and <details> that hold a comment are shown, each quote is marked and numbered in reading order
  // (<mark> and <sup> elements: this copy of the page is only printed), and the comments follow at the end.
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  };

  function markQuote(c, A) {
    const segs = new Map();  // text node -> [first, last] offset of the quote in it
    for (let k = A.a; k < A.b; k++) {
      const s = segs.get(I.node[k]);
      if (s) s[1] = I.off[k]; else segs.set(I.node[k], [I.off[k], I.off[k]]);
    }
    let last = null;
    for (const [n, [from, to]] of [...segs].reverse()) {  // from the end: the earlier offsets stay valid
      const end = Math.min(to + 1, n.data.length);
      if (!n.isConnected || from >= end || n.parentElement?.namespaceURI !== "http://www.w3.org/1999/xhtml") continue;
      const mid = from > 0 ? n.splitText(from) : n;
      if (end - from < mid.data.length) mid.splitText(end - from);
      const m = el("mark", "pr-hl" + (c.mark ? " mark" : c.status === "resolved" ? " done" : ""));
      mid.replaceWith(m);
      m.append(mid);
      last ||= m;
    }
    if (c.mark) return;  // a highlight alone: no number
    const n = el("sup", "pr-n", String(c.n));
    if (last) last.after(n);
    else {  // text in an SVG figure: the number after the figure
      const e = elOf(A.r.endContainer);
      (e?.closest?.("svg") || e)?.after?.(n);
    }
  }

  function printView() {
    const P = PRINT;
    const marks = (Array.isArray(P.highlights) ? P.highlights : []).map((h) => ({ ...h, mark: true, show: true }));
    comments = (Array.isArray(P.comments) ? P.comments : []).map((c) => ({ ...c, show: true }));
    const cs = comments;
    comments = [...cs, ...marks];
    anchorAll();
    for (const A of anchors.values()) {
      if (shown(A.r)) continue;
      for (let e = elOf(A.r.startContainer); e && e !== document.body; e = e.parentElement) {
        if (e.localName === "details") e.open = true;
        else if (getComputedStyle(e).display === "none") e.style.setProperty("display", "revert", "important");
      }
    }
    anchorAll();  // the copy of each quote that is shown now
    const byPos = (x, y) => anchors.get(x.id).a - anchors.get(y.id).a;
    const placed = cs.filter((c) => anchors.has(c.id)).sort(byPos);
    const order = [...placed, ...cs.filter((c) => !anchors.has(c.id))];
    order.forEach((c, i) => (c.n = i + 1));
    // from the end of the page: the text nodes split for a later quote leave the earlier offsets valid
    for (const c of [...placed, ...marks.filter((m) => anchors.has(m.id))].sort(byPos).reverse()) markQuote(c, anchors.get(c.id));

    const sec = el("section", "pr-appendix");
    sec.append(el("h2", "", "Review comments"),
      el("p", "pr-sub", `${P.name || ""} · ${order.length} comment${order.length === 1 ? "" : "s"} · ${P.date || ""}`));
    const ol = el("ol");
    for (const c of order) {
      const li = el("li");
      const meta = el("div", "pr-meta");
      meta.append(el("span", "pr-n", String(c.n)), " ", el("strong", "", c.where || ""),
        ` · ${c.author || ""}, ${(c.created || "").slice(0, 10)}`);
      if (c.status === "resolved") meta.append(" · resolved");
      if (!anchors.has(c.id)) meta.append(el("span", "pr-lost", " · text not found in this version of the page"));
      li.append(meta, el("blockquote", "", (c.quote || "").replace(/\s+/g, " ").trim()), el("div", "pr-body", c.body || ""));
      for (const r of Array.isArray(c.replies) ? c.replies : [])
        li.append(el("div", "pr-reply", `${r.author || "?"} (${(r.created || "").slice(0, 10)}): ${r.body || ""}`));
      ol.append(li);
    }
    sec.append(ol);
    document.body.append(sec);

    const css = new CSSStyleSheet();
    css.replaceSync(`@page { size: 1240px 1754px; margin: 30px; }
      :root { print-color-adjust: exact; -webkit-print-color-adjust: exact; }
      mark.pr-hl { background: rgba(255, 200, 0, .55) !important; color: inherit !important; padding: 0 !important; border-radius: 2px; }
      mark.pr-hl.done { background: rgba(150, 160, 170, .35) !important; }
      mark.pr-hl.mark { background: rgba(150, 220, 120, .45) !important; }
      sup.pr-n, .pr-meta .pr-n { display: inline-block; font: 700 11px/16px system-ui, sans-serif !important; min-width: 16px;
        text-align: center; color: #fff !important; background: #d97706 !important; border-radius: 8px; padding: 0 4px;
        margin: 0 1px 0 3px; vertical-align: super; font-style: normal !important; text-decoration: none !important; }
      .pr-meta .pr-n { vertical-align: baseline; margin: 0 4px 0 0; }
      .pr-appendix { display: block !important; break-before: page; max-width: 1000px; margin: 0 auto; padding: 24px 32px;
        background: #fff; color: #1d2329; font: 15px/1.5 system-ui, sans-serif; text-align: left; }
      .pr-appendix h2 { font: 600 26px/1.2 system-ui, sans-serif; margin: 0 0 4px; color: #1d2329; }
      .pr-appendix .pr-sub { color: #66707a; margin: 0 0 16px; font-size: 13px; }
      .pr-appendix ol { list-style: none; padding: 0; margin: 0; }
      .pr-appendix li { break-inside: avoid; border-top: 1px solid #d9dde2; padding: 12px 0; margin: 0; }
      .pr-appendix .pr-meta { font-size: 13px; color: #66707a; }
      .pr-appendix .pr-meta strong { color: #1d2329; font-weight: 600; }
      .pr-appendix .pr-lost { color: #a12a20; }
      .pr-appendix blockquote { margin: 6px 0; padding: 2px 0 2px 10px; border-left: 3px solid #f0c000; color: #48525c;
        font-style: italic; font-size: 14px; }
      .pr-appendix .pr-body { white-space: pre-wrap; margin: 4px 0; }
      .pr-appendix .pr-reply { white-space: pre-wrap; margin: 4px 0 0 18px; color: #333; font-size: 14px; }`);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, css];
    // a video shown prints its first frame: ask for it (the page may defer loading)
    for (const v of document.querySelectorAll("video")) {
      if (!v.checkVisibility()) continue;
      v.preload = "auto";
      try { v.load(); } catch {}
    }
  }

  if (PRINT) {
    buildIndex();
    printView();
    return;
  }

  // -------------------------------------------------------------------------------------- what the reader does
  function selection() {
    const sel = getSelection();
    if (!sel.rangeCount || sel.isCollapsed) return null;
    const r = sel.getRangeAt(0);
    let quote = sel.toString().replace(/\s+/g, " ").trim();
    if (!quote) return null;
    if (!I.start.has(r.startContainer) && r.startContainer.nodeType === 3 && /\S/.test(r.startContainer.data)) {
      buildIndex();  // text the page added since: index it
      anchorAll();
    }
    const a = posOf(r.startContainer, r.startOffset), b = posOf(r.endContainer, r.endOffset);
    if (b > a && I.s.slice(a, b) !== compact(quote)) quote = textOf(a, b) || quote;
    const box = r.getBoundingClientRect(), all = boxes(r), last = all[all.length - 1];
    const rect = (x) => x && { left: x.left, top: x.top, right: x.right, bottom: x.bottom };
    // the highlights (without a comment) it overlaps or touches: the app replaces them with one over them all
    const merge = [];
    let a2 = a, b2 = b;
    for (const c of comments) {
      const A = c.mark && anchors.get(c.id);
      if (A && A.a <= b && A.b >= a) { merge.push(c.id); a2 = Math.min(a2, A.a); b2 = Math.max(b2, A.b); }
    }
    return { quote, prefix: textOf(a - 120, a).slice(-120), suffix: textOf(b, b + 120).slice(0, 120), pos: a,
      hash: location.hash, where: whereOf(location.hash, headingBefore(r.startContainer, true)),
      box: rect(box), last: rect(last), merge, markAs: merge.length ? { quote: textOf(a2, b2), pos: a2,
        prefix: textOf(a2 - 120, a2).slice(-120), suffix: textOf(b2, b2 + 120).slice(0, 120) } : null };
  }

  function hit(x, y) {
    const ids = [...anchors.keys()].filter((id) => comments.find((c) => c.id === id)?.show);
    const rank = (id) => (id === active ? 0 : comments.find((c) => c.id === id)?.mark ? 2 : 1);  // a comment over a highlight
    ids.sort((p, q) => rank(p) - rank(q));
    for (const id of ids)
      if (boxes(anchors.get(id).r).some((b) => x >= b.left && x <= b.right && y >= b.top && y <= b.bottom)) return id;
    return null;
  }

  function onSelect(e) {
    if (e.type === "mouseup" && e.button !== 0) return;
    setTimeout(() => {
      const s = selection();
      if (s) post({ type: "selection", ...s });
      else post({ type: "selection", none: true, x: e.clientX || 0, y: e.clientY || 0,
        hit: e.type === "mouseup" && getSelection().isCollapsed ? hit(e.clientX, e.clientY) : null });
    }, 0);
  }
  document.addEventListener("mouseup", onSelect);
  document.addEventListener("keyup", (e) => { if (e.shiftKey || e.key === "Shift") onSelect(e); });

  // The app's keys (C, N, P, F, Esc, zoom, Ctrl+O) go to the app: the page has the keyboard once clicked.
  document.addEventListener("keydown", (e) => {
    if (e.defaultPrevented || e.isComposing || e.target.closest?.("input, textarea, select, [contenteditable]")) return;
    const k = e.key.toLowerCase(), plain = !e.ctrlKey && !e.metaKey && !e.altKey;
    const ours = (plain && ["c", "n", "p", "f", "escape", "+", "=", "-", "0", "delete", "backspace"].includes(k)) ||
      (["o", "z", "y"].includes(k) && (e.ctrlKey || e.metaKey) && !e.altKey);
    if (!ours || (k === "c" && !selection())) return;
    e.preventDefault();
    post({ type: "key", key: e.key, ctrl: e.ctrlKey, meta: e.metaKey, alt: e.altKey, shift: e.shiftKey });
  });

  // A link to another page goes to the app, which opens it in a browser tab; one to a place in this page is followed.
  document.addEventListener("click", (e) => {
    if (e.defaultPrevented || e.button !== 0) return;
    const a = e.target.closest?.("a");
    const href = a && (a.getAttribute("href") ?? a.getAttributeNS("http://www.w3.org/1999/xlink", "href"));
    if (!href) return;
    let u;
    try { u = new URL(href, location.href); } catch { return; }
    if (u.hash && u.href.split("#")[0] === location.href.split("#")[0]) return;
    e.preventDefault();
    post({ type: "link", href: u.href });
  });

  // Where the reader is (for the app's N / P, focus bar and the comment card beside its passage).
  function activeRect() {
    const A = anchors.get(active);
    const b = A && shown(A.r) ? boxes(A.r)[0] : null;
    return b ? { left: b.left, top: b.top, right: b.right, bottom: b.bottom } : null;
  }
  function sendScroll() {
    const x = innerWidth / 2, y = innerHeight / 3;
    let node = null, off = 0;
    const cp = document.caretPositionFromPoint?.(x, y);
    if (cp) { node = cp.offsetNode; off = cp.offset; } else {
      const cr = document.caretRangeFromPoint?.(x, y);
      if (cr) { node = cr.startContainer; off = cr.startOffset; }
    }
    if (!node || !document.body.contains(node)) { node = document.elementFromPoint(x, y); off = 0; }
    const inBody = node && document.body.contains(node);
    post({ type: "scroll", y: scrollY, hash: location.hash, rect: activeRect(),
      where: whereOf(location.hash, inBody ? headingBefore(node, true) : ""), pos: inBody ? posOf(node, off) : null });
  }
  let sf = 0;
  const onScroll = () => { if (!sf) sf = requestAnimationFrame(() => { sf = 0; sendScroll(); }); };
  addEventListener("scroll", onScroll, { passive: true, capture: true });
  addEventListener("resize", () => { I.vis = null; onScroll(); });

  // A route or a <details> changes what is shown: anchor again, the shown copy of a quote first.
  const reshow = () => { I.vis = null; anchorAll(); draw(); report(); onScroll(); };
  addEventListener("hashchange", () => setTimeout(reshow, 0));
  document.addEventListener("toggle", (e) => e.target.localName === "details" && reshow(), true);

  // The page changed its own text: index again when a highlight lost its text or a comment is still unplaced.
  let mt = 0, lastIndex = 0;
  new MutationObserver(() => {
    clearTimeout(mt);
    mt = setTimeout(() => {
      const lost = [...anchors.values()].some((A) => !A.r.startContainer.isConnected || !A.r.endContainer.isConnected);
      const unplaced = comments.length > anchors.size && Date.now() - lastIndex > 2000;
      if (!lost && !unplaced) return;
      lastIndex = Date.now();
      buildIndex();
      reshow();
    }, 400);
  }).observe(document.body, { childList: true, subtree: true, characterData: true });

  // ---------------------------------------------------------------------------------------------- from the app
  addEventListener("message", (e) => {
    const m = e.data;
    if (e.source !== parent || !m?.paperReview) return;
    if (m.type === "comments") {
      comments = Array.isArray(m.comments) ? m.comments : [];
      active = m.active ?? null;
      anchorAll();
      draw();
      report();
      sendScroll();
    } else if (m.type === "reveal") reveal(m.id, m.flash);
    else if (m.type === "zoom") {
      document.documentElement.style.zoom = m.z === 1 ? "" : String(m.z);
      onScroll();
    } else if (m.type === "restore") {
      const go = () => window.scrollTo(0, m.y || 0);
      go();
      if (document.readyState !== "complete") {  // images still loading move the text: once more when they are in
        const y0 = scrollY;
        addEventListener("load", () => { if (Math.abs(scrollY - y0) < 2) go(); }, { once: true });
      }
    } else if (m.type === "clear") getSelection().removeAllRanges();
  });

  buildIndex();
  post({ type: "ready", hash: location.hash });
})();
