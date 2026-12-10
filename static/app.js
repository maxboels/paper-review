// paper_review front end: PDF.js pages with a text layer, highlights for comments, the comment list and the
// .tex source pane. The server (paper_review.py) stores every comment in <stem>.comments.json beside the document.
// An HTML document shows in a sandboxed frame instead; static/frame.js, inside it, highlights and reports (below).
import * as pdfjsLib from "/vendor/pdf.min.mjs";

pdfjsLib.GlobalWorkerOptions.workerSrc = "/vendor/pdf.worker.min.mjs";
const TOKEN = document.querySelector('meta[name="review-token"]').content;
const $ = (s) => document.querySelector(s);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

const S = {
  docs: [], doc: null, author: "", pdf: null, pages: [], scale: 1, fit: true, comments: [], anchors: new Map(),
  filter: "open", active: null, state: {}, editing: false, pendingRefresh: false, sel: null, gen: 0, src: null,
  focus: localStorage.getItem("paper_review.focus") === "1", boot: null, tabs: [], prevTab: null,
  marks: [], marking: null, markOn: null,  // highlights without a comment; the one the bar beside it acts on
};
const isHtml = () => S.doc?.kind === "html";

async function api(path, opts = {}) {
  const o = { ...opts, headers: { "Content-Type": "application/json", "X-Review-Token": TOKEN } };
  if (o.body && typeof o.body !== "string") o.body = JSON.stringify(o.body);
  const r = await fetch(path, o);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}

function toast(msg, ms = 3500) {
  const t = $("#toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => (t.hidden = true), ms);
}

// ------------------------------------------------------------------------------------------------ text matching
// Text is compared without whitespace or hyphens, case-folded and NFKC-normalised (ligatures), so a quote still
// matches after a rebuild moves its line breaks or hyphenation.
const DROP = /[\s\-­‐‑]/;
function compact(str) {
  let s = "";
  for (let i = 0; i < (str || "").length; i++) {
    const ch = str[i];
    if (!DROP.test(ch)) s += ch.normalize("NFKC").toLowerCase();
  }
  return s;
}
function buildIndex(root) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let s = "";
  const map = [];
  for (let node; (node = walker.nextNode()); ) {
    const t = node.data;
    for (let i = 0; i < t.length; i++) {
      if (DROP.test(t[i])) continue;
      const n = t[i].normalize("NFKC").toLowerCase();
      for (let k = 0; k < n.length; k++) {
        s += n[k];
        map.push([node, i]);
      }
    }
  }
  return { s, map };
}
const commonSuffix = (a, b) => {
  let k = 0;
  while (k < a.length && k < b.length && a[a.length - 1 - k] === b[b.length - 1 - k]) k++;
  return k;
};
const commonPrefix = (a, b) => {
  let k = 0;
  while (k < a.length && k < b.length && a[k] === b[k]) k++;
  return k;
};

function anchor(c) {
  const q = compact(c.quote);
  if (!q) return null;
  const pages = S.pages.filter((P) => P.text);
  pages.sort((a, b) => Math.abs(a.n - c.page) - Math.abs(b.n - c.page));
  const pre = compact(c.prefix).slice(-40), suf = compact(c.suffix).slice(0, 40);
  let best = null;
  for (const P of pages) {
    for (let i = P.text.s.indexOf(q); i >= 0; i = P.text.s.indexOf(q, i + 1)) {
      const sc = commonSuffix(P.text.s.slice(Math.max(0, i - pre.length), i), pre) +
        commonPrefix(P.text.s.slice(i + q.length, i + q.length + suf.length), suf) - 0.01 * Math.abs(P.n - c.page);
      if (!best || sc > best.sc) best = { P, a: i, b: i + q.length, exact: true, sc };
    }
    if (best && best.P.n === c.page) break;
  }
  if (best) return best;
  if (q.length >= 16) {  // the quote's text changed: find its head and its tail close together
    const k = Math.min(24, Math.floor(q.length / 2));
    const head = q.slice(0, k), tail = q.slice(-k);
    for (const P of pages) {
      for (let i = P.text.s.indexOf(head); i >= 0; i = P.text.s.indexOf(head, i + 1)) {
        const j = P.text.s.indexOf(tail, i + k);
        if (j >= 0 && j + k - i <= q.length * 1.6 + 20) return { P, a: i, b: j + k, exact: false };
      }
    }
  }
  return null;
}

function rangeOf(P, a, b) {
  const r = document.createRange();
  const [n0, o0] = P.text.map[a], [n1, o1] = P.text.map[b - 1];
  r.setStart(n0, o0);
  r.setEnd(n1, o1 + 1);
  return r;
}

function rectsOf(range, P) {
  const pr = P.div.getBoundingClientRect();
  const rs = [];
  for (const r of range.getClientRects()) {
    if (r.width < 1 || r.height < 1) continue;
    rs.push([(r.left - pr.left) / S.scale, (r.top - pr.top) / S.scale, (r.right - pr.left) / S.scale,
      (r.bottom - pr.top) / S.scale]);
  }
  rs.sort((a, b) => a[1] - b[1] || a[0] - b[0]);
  const out = [];
  for (const r of rs) {  // one box per line
    const L = out[out.length - 1];
    const sameLine = L && Math.abs((L[1] + L[3]) / 2 - (r[1] + r[3]) / 2) < Math.min(L[3] - L[1], r[3] - r[1]) / 2;
    if (sameLine && r[0] <= L[2] + 6) {
      L[0] = Math.min(L[0], r[0]); L[1] = Math.min(L[1], r[1]); L[2] = Math.max(L[2], r[2]); L[3] = Math.max(L[3], r[3]);
    } else out.push(r.slice());
  }
  return out.map((r) => r.map((v) => Math.round(v * 10) / 10));
}

function anchorAll() {
  if (isHtml()) { syncFrame(); return; }
  S.anchors = new Map();
  for (const c of [...S.comments, ...S.marks]) {
    const A = anchor(c);
    if (!A) continue;
    A.rects = rectsOf(rangeOf(A.P, A.a, A.b), A.P);
    S.anchors.set(c.id, A);
  }
}

// ------------------------------------------------------------------------------------------------------ the pages
function saveView() {
  if (isHtml()) return { y: H.y, hash: H.hash };
  const v = $("#viewer");
  const P = S.pages.find((P) => P.div.offsetTop + P.div.offsetHeight > v.scrollTop) || S.pages[0];
  return P ? { n: P.n, frac: (v.scrollTop - P.div.offsetTop) / P.div.offsetHeight } : null;
}
function restoreView(view) {
  const P = view && S.pages[Math.min(view.n, S.pages.length) - 1];
  if (P) $("#viewer").scrollTop = P.div.offsetTop + view.frac * P.div.offsetHeight;
}

async function layoutPages(view) {
  const gen = ++S.gen;
  const box = $("#pages");
  const first = await S.pdf.getPage(1);
  if (S.fit) S.scale = Math.max(0.5, Math.min(4, fitWidth() / first.getViewport({ scale: 1 }).width));
  $("#zoomVal").textContent = Math.round(S.scale * 100) + "%";
  const pages = [];
  for (let n = 1; n <= S.pdf.numPages; n++) {
    const page = n === 1 ? first : await S.pdf.getPage(n);
    if (gen !== S.gen) return;
    const vp = page.getViewport({ scale: S.scale });
    const div = el("div", "page");
    div.dataset.page = n;
    div.style.width = vp.width + "px";
    div.style.height = vp.height + "px";
    div.style.setProperty("--scale-factor", S.scale);
    const canvasWrap = el("div", "canvasWrap"), hl = el("div", "hlLayer"), tl = el("div", "textLayer");
    div.append(canvasWrap, hl, tl);
    tl.addEventListener("mousedown", () => tl.classList.add("selecting"));
    pages.push({ n, page, vp, div, canvasWrap, hl, tl, canvasDone: false, text: null });
  }
  applyRoom();
  box.replaceChildren(...pages.map((P) => P.div));
  S.pages = pages;
  await Promise.all(pages.map(async (P) => {
    const layer = new pdfjsLib.TextLayer({ textContentSource: P.page.streamTextContent(), container: P.tl, viewport: P.vp });
    await layer.render();
    P.tl.append(el("div", "endOfContent"));
    P.text = buildIndex(P.tl);
  }));
  if (gen !== S.gen) return;
  restoreView(view);
  anchorAll();
  drawHighlights();
  renderList();
  S.io?.disconnect();
  S.io = new IntersectionObserver((es) => es.forEach((e) => e.isIntersecting && renderCanvas(S.pages[+e.target.dataset.page - 1])),
    { root: $("#viewer"), rootMargin: "900px 0px" });
  pages.forEach((P) => S.io.observe(P.div));
  placePeek();
  updateHud();
}

// Fit to the viewer's width. In focus, no wider than a comfortable reading width, and, when the window is wide
// enough, with a column kept free on the right for a comment to open beside its passage.
const PEEK_ROOM = 380;
function focusRoom() {
  const w = $("#viewer").clientWidth - 56;
  return S.focus && w - PEEK_ROOM >= 700 ? PEEK_ROOM : 0;
}
function applyRoom() {
  $("#pages").style.paddingRight = focusRoom() ? `${focusRoom() + 24}px` : "";
  if (H.frame) H.frame.style.width = focusRoom() ? `calc(100% - ${focusRoom() + 24}px)` : "";
}
function fitWidth() {
  const w = $("#viewer").clientWidth - 56;
  return S.focus ? Math.min(w - focusRoom(), 1000) : w;
}

async function renderCanvas(P) {
  if (!P || P.canvasDone) return;
  P.canvasDone = true;
  const dpr = window.devicePixelRatio || 1;
  const c = el("canvas");
  c.width = Math.floor(P.vp.width * dpr);
  c.height = Math.floor(P.vp.height * dpr);
  c.style.width = P.vp.width + "px";
  c.style.height = P.vp.height + "px";
  P.canvasWrap.append(c);
  await P.page.render({ canvasContext: c.getContext("2d"), viewport: P.vp, transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null }).promise;
}

function visible(c) {
  return S.filter === "all" || (S.filter === "open") === (c.status !== "resolved");
}

function drawHighlights() {
  if (isHtml()) { syncFrame(); return; }
  for (const P of S.pages) P.hl.replaceChildren();
  const paint = (A, cls, id) => {
    for (const [x0, y0, x1, y1] of A.rects) {
      const h = el("div", cls);
      h.dataset.id = id;
      Object.assign(h.style, { left: x0 * S.scale + "px", top: y0 * S.scale + "px", width: (x1 - x0) * S.scale + "px",
        height: (y1 - y0) * S.scale + "px" });
      A.P.hl.append(h);
    }
  };
  for (const m of S.marks) {  // under the comments, whatever the filter
    const A = S.anchors.get(m.id);
    if (A) paint(A, "hl mark" + (m.id === S.markOn ? " on" : ""), m.id);
  }
  for (const c of S.comments) {
    const A = S.anchors.get(c.id);
    if (A && visible(c)) paint(A, "hl" + (c.status === "resolved" ? " done" : "") + (c.id === S.active ? " active" : ""), c.id);
  }
}

// --------------------------------------------------------------------------------------------- the comment list
const fmtTime = (s) => {
  if (!s) return "";
  const d = new Date(s);
  return isNaN(d) ? s : d.toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
};

function sortKey(c) {
  const A = S.anchors.get(c.id);
  if (isHtml()) return A ? A.pos : 1e12 + (c.pos || 0);
  return A ? A.P.n * 1e4 + (A.rects[0]?.[1] || 0) : 1e9 + (c.page || 0);
}

// Where a comment is, for its card: the page in a PDF; in an HTML page, the #route and heading it was made under.
function place(c, A) {
  if (isHtml()) return c.where || A?.where || "the page";
  return A ? `p. ${A.P.n}` : `p. ${c.page}`;
}

function renderList() {
  if (S.editing) { S.pendingRefresh = true; return; }
  const list = $("#list");
  const open = S.comments.filter((c) => c.status !== "resolved").length;
  $("#counts").textContent = `${open} open · ${S.comments.length - open} resolved`;
  showRun();
  refreshPeek();
  updateHud();
  const shown = S.comments.filter(visible).sort((a, b) => sortKey(a) - sortKey(b));
  if (!shown.length) {
    list.replaceChildren(el("p", "empty", S.comments.length ? "Nothing under this filter." :
      "No comments yet. Select text in the document: it stays highlighted; Comment (or C) adds a note to it."));
    return;
  }
  list.replaceChildren(...shown.map(card));
  const act = list.querySelector(".card.active");
  if (act) act.scrollIntoView({ block: "nearest" });
}

function card(c) {
  const A = S.anchors.get(c.id);
  const d = el("div", "card" + (c.id === S.active ? " active" : "") + (c.status === "resolved" ? " resolved" : "") +
    (c.suggestion?.body ? " suggested" : ""));
  d.dataset.id = c.id;
  const meta = el("div", "meta");
  const pg = el("span", "pg", place(c, A));
  pg.title = pg.textContent;
  meta.append(pg, el("span", "who", c.author || ""), el("span", "when", fmtTime(c.created)));
  if (!A) {  // (an HTML page's frame may not have placed the comments yet)
    if (!isHtml() || H.anchored) meta.append(el("span", "tag lost", `text not found in this ${isHtml() ? "page" : "PDF"}`));
  } else if (!A.exact) meta.append(el("span", "tag", "text changed"));
  if (c.status === "resolved") meta.append(el("span", "tag ok", "resolved"));
  if (reading(c.id)) meta.append(el("span", "tag claude run", "Claude is reading"));
  d.append(meta, el("blockquote", "", c.quote.replace(/\s+/g, " ").trim()), el("div", "bodyText", c.body));
  if (c.suggestion?.body) d.append(suggestion(c, d));
  if (c.replies?.length) {
    const rs = el("div", "replies");
    for (const r of c.replies) {
      const x = el("div", "reply");
      const h = el("div");
      h.append(el("span", "who", r.author || ""), el("span", "when", fmtTime(r.created)));
      x.append(h, el("div", "txt", r.body));
      rs.append(x);
    }
    d.append(rs);
  }
  const acts = el("div", "actions");
  const btn = (label, fn, cls) => {
    const b = el("button", cls || "", label);
    b.addEventListener("click", (e) => { e.stopPropagation(); fn(b); });
    acts.append(b);
    return b;
  };
  btn("Reply", () => editor(d, "", "Reply", async (t) => updateComment(await api(`/api/doc/${S.doc.id}/comments/${c.id}/replies`, { method: "POST", body: { body: t, author: S.author } }))));
  btn("Edit", () => editor(d, c.body, "Save", async (t) => updateComment(await api(`/api/doc/${S.doc.id}/comments/${c.id}`, { method: "PATCH", body: { body: t } }))));
  btn(c.status === "resolved" ? "Reopen" : "Resolve", async () => updateComment(await api(`/api/doc/${S.doc.id}/comments/${c.id}`,
    { method: "PATCH", body: { status: c.status === "resolved" ? "open" : "resolved" } })));
  if (!running()) btn("Ask Claude", () => askClaude([c.id], localStorage.getItem("paper_review.ask") || ""), "claude")
    .title = "Claude reads the document and suggests a clearer version of this note";
  if (c.src) btn(`${c.src.file}:${c.src.line}`, () => { if (S.focus) setFocus(false); setActive(c.id, false); showSource(c.src); },
    "src").title = "Show the .tex lines";
  else if (S.doc.has_src) btn("Find source", async () => {
    const r = await api(`/api/doc/${S.doc.id}/comments/${c.id}`, { method: "PATCH", body: { relocate: true } });
    updateComment(r);
    if (r.src) showSource(r.src); else toast("No .tex lines match this quote.");
  });
  btn("Delete", async () => {
    if (!confirm("Delete this comment and its replies?")) return;
    await api(`/api/doc/${S.doc.id}/comments/${c.id}`, { method: "DELETE" });
    S.comments = S.comments.filter((x) => x.id !== c.id);
    S.anchors.delete(c.id);
    drawHighlights();
    renderList();
  });
  d.append(acts);
  d.addEventListener("click", () => setActive(c.id, true));
  return d;
}

function editor(cardDiv, initial, label, save) {
  cardDiv.querySelector(".editBox")?.remove();
  const box = el("div", "editBox");
  const ta = el("textarea");
  ta.rows = 3;
  ta.value = initial;
  const row = el("div", "row");
  const cancel = el("button", "", "Cancel"), ok = el("button", "primary", label);
  row.append(el("span", "spacer"), cancel, ok);
  box.append(ta, row);
  box.addEventListener("click", (e) => e.stopPropagation());
  cardDiv.append(box);
  S.editing = true;
  ta.focus();
  const done = () => {
    box.remove();
    S.editing = false;
    if (S.pendingRefresh) { S.pendingRefresh = false; refreshComments(); }
  };
  const submit = async () => {
    const t = ta.value.trim();
    if (!t) return;
    ok.disabled = true;
    try { S.editing = false; await save(t); } catch (e) { S.editing = true; ok.disabled = false; toast("Not saved: " + e.message); return; }
    done();
  };
  cancel.addEventListener("click", done);
  ok.addEventListener("click", submit);
  ta.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) submit();
    if (e.key === "Escape") done();
  });
}

function updateComment(c) {
  const i = S.comments.findIndex((x) => x.id === c.id);
  if (i >= 0) S.comments[i] = c; else S.comments.push(c);
  if (isHtml()) { syncFrame(); renderList(); return; }
  const A = anchor(c);
  if (A) { A.rects = rectsOf(rangeOf(A.P, A.a, A.b), A.P); S.anchors.set(c.id, A); } else S.anchors.delete(c.id);
  drawHighlights();
  renderList();
}

function setActive(id, scroll) {
  S.active = id;
  drawHighlights();
  renderList();
  const A = S.anchors.get(id);
  if (A && scroll && isHtml()) sendFrame({ type: "reveal", id, flash: true });
  else if (A && scroll) {
    const v = $("#viewer");
    const y = A.P.div.offsetTop + A.rects[0][1] * S.scale;
    v.scrollTo({ top: y - v.clientHeight / 3, behavior: "smooth" });
    A.P.hl.querySelectorAll(`.hl[data-id="${id}"]`).forEach((h) => h.classList.add("flash"));
  }
  if (S.focus) { showPeek(id); return; }
  const c = S.comments.find((x) => x.id === id);
  if (c?.src && !$("#srcPane").hidden) showSource(c.src);
}

// The next or the previous comment in reading order; from where the reader is when none is selected.
function stepComment(dir) {
  const list = S.comments.filter((c) => visible(c) && S.anchors.has(c.id)).sort((a, b) => sortKey(a) - sortKey(b));
  if (!list.length) { toast(S.comments.length ? "No comment under this filter." : "No comments yet."); return; }
  let i = list.findIndex((c) => c.id === S.active);
  if (i < 0) {
    let here = H.pos ?? 0;
    if (!isHtml()) {
      const v = $("#viewer"), y = v.scrollTop + v.clientHeight / 3;
      const P = S.pages.find((P) => P.div.offsetTop + P.div.offsetHeight > y) || S.pages[S.pages.length - 1];
      here = P.n * 1e4 + (y - P.div.offsetTop) / S.scale;
    }
    i = dir > 0 ? list.findIndex((c) => sortKey(c) >= here) : list.findLastIndex((c) => sortKey(c) < here);
    if (i < 0) i = dir > 0 ? 0 : list.length - 1;
  } else i = (i + dir + list.length) % list.length;
  setActive(list[i].id, true);
}

// ------------------------------------------------------------------------------------------------------- focus
function setFocus(on) {
  S.focus = on;
  document.body.classList.toggle("focus", on);
  $("#focusBtn").classList.toggle("on", on);
  $("#hud").hidden = !on;
  localStorage.setItem("paper_review.focus", on ? "1" : "0");
  hidePeek();
  applyRoom();
  if (on) {  // show how to leave, then fade
    $("#hud").classList.add("show");
    clearTimeout(setFocus.t);
    setFocus.t = setTimeout(() => $("#hud").classList.remove("show"), 2500);
  }
  updateHud();  // the viewer's new width re-fits the pages (the ResizeObserver in init)
}

function updateHud() {
  if (!S.focus) return;
  const v = $("#viewer"), y = v.scrollTop + v.clientHeight / 2;
  const P = S.pages.find((P) => P.div.offsetTop + P.div.offsetHeight > y) || S.pages[S.pages.length - 1];
  const open = S.comments.filter((c) => c.status !== "resolved").length;
  $("#hudPage").textContent = isHtml() ? H.where : P ? `p. ${P.n} / ${S.pages.length}` : "";
  $("#hudCount").textContent = `${open} open comment${open === 1 ? "" : "s"}`;
}

// A comment's card, beside its passage: in the margin right of the page when it fits, else over the page's edge.
function showPeek(id) {
  const c = S.comments.find((x) => x.id === id);
  if (!S.focus || !c || !S.anchors.has(id)) { hidePeek(); return; }
  const pk = $("#peek");
  pk.dataset.id = id;
  pk.replaceChildren(card(c));
  pk.hidden = false;
  placePeek();
}

function hidePeek() {
  const pk = $("#peek");
  pk.hidden = true;
  pk.replaceChildren();
  delete pk.dataset.id;
}

function refreshPeek() {
  const pk = $("#peek");
  if (pk.hidden || !pk.dataset.id || pk.querySelector(".editBox")) return;
  if (S.comments.some((c) => c.id === pk.dataset.id)) showPeek(pk.dataset.id); else hidePeek();
}

function placePeek() {
  const pk = $("#peek");
  if (pk.hidden) return;
  const A = S.anchors.get(pk.dataset.id);
  if (!A) { hidePeek(); return; }
  const w = pk.offsetWidth, h = pk.offsetHeight;
  let left, y;
  if (isHtml()) {  // beside the frame, level with the passage (as the frame last reported it)
    const fr = H.frame.getBoundingClientRect();
    left = fr.right + 12;
    y = H.rect ? fr.top + H.rect.top : parseFloat(pk.style.top) + 12 || fr.top + 40;
  } else {
    const pr = A.P.div.getBoundingClientRect();
    left = pr.right + 18;
    y = pr.top + A.rects[0][1] * S.scale;
  }
  if (left + w > window.innerWidth - 8) left = Math.max(8, window.innerWidth - w - 14);
  const top = Math.max(12, Math.min(window.innerHeight - h - 12, y - 12));
  pk.style.left = left + "px";
  pk.style.top = top + "px";
}

// ------------------------------------------------------------------------------------------------------ the source
async function showSource(src) {
  $("#srcPane").hidden = false;
  $("#srcToggle").classList.add("on");
  let s;
  try { s = await api(`/api/doc/${S.doc.id}/source?file=${encodeURIComponent(src.file)}`); } catch (e) { toast(e.message); return; }
  S.src = src;
  $("#srcName").textContent = `${src.file}:${src.line}${src.end_line > src.line ? "–" + src.end_line : ""}`;
  const open = $("#srcOpen");
  open.hidden = false;
  open.href = `vscode://file${s.abs.startsWith("/") ? "" : "/"}${s.abs}:${src.line}`;
  const body = $("#srcBody");
  body.replaceChildren(...s.lines.map((t, i) => {
    const n = i + 1;
    const row = el("div", "ln" + (n >= src.line && n <= src.end_line ? " hit" : ""));
    const tx = el("span", "t");
    const m = t.match(/(^|[^\\])%/);
    if (m) {
      const k = m.index + m[1].length;
      tx.append(t.slice(0, k), el("span", "cmt", t.slice(k)));
    } else tx.textContent = t || " ";
    row.append(el("span", "n", String(n)), tx);
    return row;
  }));
  const hit = body.children[src.line - 1];
  if (hit) body.scrollTop = hit.offsetTop - body.clientHeight / 3;
}

// ---------------------------------------------------------------------------------------- selecting and composing
function pageOf(node) {
  const e = node?.nodeType === 3 ? node.parentElement : node;
  const d = e?.closest?.(".page");
  return d ? S.pages[+d.dataset.page - 1] : null;
}

// The text of a range as read: PDF.js ends each line with a <br>, which Range.toString() drops ("thefirst").
function rangeText(r) {
  const root = r.commonAncestorContainer.nodeType === 3 ? r.commonAncestorContainer.parentNode : r.commonAncestorContainer;
  const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  let out = "";
  for (let n = w.currentNode; n; n = w.nextNode()) {
    if (!r.intersectsNode(n)) continue;
    if (n.nodeType === 1) { if (n.tagName === "BR") out += " "; continue; }
    const a = n === r.startContainer ? r.startOffset : 0, b = n === r.endContainer ? r.endOffset : n.data.length;
    out += n.data.slice(a, b);
  }
  return out.replace(/\s+/g, " ");
}

function currentSelection() {
  if (isHtml()) return H.sel;
  const sel = getSelection();
  if (!sel.rangeCount || sel.isCollapsed) return null;
  let r = sel.getRangeAt(0).cloneRange();
  let P = pageOf(r.startContainer);
  if (!P) {
    P = pageOf(r.endContainer);
    if (!P) return null;
    r.setStart(P.tl, 0);
  }
  if (!P.tl.contains(r.endContainer)) r.setEnd(P.tl, P.tl.childNodes.length);
  if (!P.tl.contains(r.startContainer) && r.startContainer !== P.tl) return null;
  return selOf(P, r);
}

// A range of a page's text, as a comment or a highlight keeps it: its quote, the text around it, its boxes.
function selOf(P, r) {
  const quote = rangeText(r).trim();
  if (!quote) return null;
  const before = document.createRange();
  before.setStart(P.tl, 0);
  before.setEnd(r.startContainer, r.startOffset);
  const after = document.createRange();
  after.setStart(r.endContainer, r.endOffset);
  after.setEnd(P.tl, P.tl.childNodes.length);
  return { P, quote, prefix: rangeText(before).slice(-120), suffix: rangeText(after).slice(0, 120),
    rects: rectsOf(r, P), box: r.getBoundingClientRect(), last: [...r.getClientRects()].filter((x) => x.width > 1).pop() };
}

function onMouseUp(e) {
  document.querySelectorAll(".textLayer.selecting").forEach((t) => t.classList.remove("selecting"));
  if (e.button !== 0 || !$("#composer").hidden) return;  // (text selected while writing a comment stays unmarked)
  if (e.target.closest("#selBar, #side, #nav, #tabbar, #gear, #srcPane, #peek, #hud, dialog")) return;
  if (isHtml()) { dropTarget(); hidePeek(); return; }  // a click beside the page's frame (the frame reports its own)
  setTimeout(() => {
    const s = currentSelection();
    if (!s) {
      dropTarget();
      if (getSelection().isCollapsed && !clickHighlight(e)) hidePeek();
      return;
    }
    const same = S.marking && S.sel?.quote === s.quote && S.sel?.prefix === s.prefix;  // (a click that kept it)
    S.sel = s;
    showBar(s.last || s.box);
    if (!same) markSelection(s);
  }, 0);
}

// ------------------------------------------------------------------------------------- highlights, no comment
// Selected text stays highlighted, in a lighter colour than a comment's, without pressing C: the selection is saved
// as a highlight at once ("highlights" in the comments file). A selection that overlaps or touches a highlight
// merges with it. The bar beside the selection, or beside a highlight clicked, adds a comment to it (Comment, C) or
// takes it away (×, Delete); a comment made on exactly its passage replaces it.
function showBar(at) {
  const b = $("#selBar");
  b.hidden = false;
  b.style.left = Math.min(window.innerWidth - 130, at.right + 6) + "px";
  b.style.top = Math.max(50, at.bottom + 4) + "px";
}

function dropTarget() {  // the bar goes, and no highlight is the one it acts on
  $("#selBar").hidden = true;
  S.sel = S.marking = null;
  if (S.markOn) { S.markOn = null; drawHighlights(); }
}

// Undo and redo (Ctrl+Z, Ctrl+Shift+Z or Ctrl+Y) of the highlights made, extended and taken away. A step is
// { doc, drop: ids, add: highlights }, which the server applies at once (POST .../highlights/swap).
const U = { undo: [], redo: [], pending: null };
function remember(step) {
  U.undo.push(step);
  U.redo = U.redo.filter((x) => x.doc !== step.doc);
}

async function undo(redo) {
  await U.pending;  // a highlight still being saved is undone too
  const [from, to] = redo ? [U.redo, U.undo] : [U.undo, U.redo];
  const i = from.findLastIndex((x) => x.doc === S.doc?.id);
  if (i < 0) { toast(redo ? "Nothing to redo." : "Nothing to undo.", 1800); return; }
  const [step] = from.splice(i, 1), doc = S.doc;
  dropTarget();
  getSelection().removeAllRanges();
  if (isHtml()) { sendFrame({ type: "clear" }); H.sel = null; }
  let r;
  try { r = await api(`/api/doc/${doc.id}/highlights/swap`, { method: "POST", body: { drop: step.drop, add: step.add } }); }
  catch (e) { from.splice(i, 0, step); toast((redo ? "Not redone: " : "Not undone: ") + e.message); return; }
  const gone = S.marks.filter((m) => r.removed.includes(m.id));
  to.push({ doc: doc.id, drop: r.added.map((h) => h.id), add: gone });
  if (S.doc !== doc) return;
  S.marks = S.marks.filter((m) => !r.removed.includes(m.id)).concat(r.added);
  r.removed.forEach((id) => S.anchors.delete(id));
  if (isHtml()) syncFrame();
  else { r.added.forEach(placeMark); drawHighlights(); }
  const what = r.added.length && r.removed.length ? "changed back" : r.added.length ? "put back" : "taken away";
  toast(`${redo ? "Redone" : "Undone"}: highlight ${what}`, 1800);
}

function markSelection(s) {
  const doc = S.doc;
  let body;
  if (s.html) {  // the frame merged it with the highlights it overlaps (markAs)
    const u = s.markAs || s;
    body = { quote: u.quote, prefix: u.prefix, suffix: u.suffix, where: s.where, hash: s.hash, pos: u.pos, merge: s.merge };
  } else {
    const A = anchor({ quote: s.quote, prefix: s.prefix, suffix: s.suffix, page: s.P.n });
    let u = s;
    const merge = [];
    if (A) {
      let a = A.a, b = A.b;
      for (const m of S.marks) {
        const M = S.anchors.get(m.id);
        if (M && M.P === A.P && M.a <= b && M.b >= a) { merge.push(m.id); a = Math.min(a, M.a); b = Math.max(b, M.b); }
      }
      if (merge.length) u = selOf(A.P, rangeOf(A.P, a, b)) || s;
    }
    body = { page: u.P.n, rects: u.rects, quote: u.quote, prefix: u.prefix, suffix: u.suffix, merge };
  }
  const p = api(`/api/doc/${doc.id}/highlights`, { method: "POST", body: { ...body, author: S.author } }).then((r) => {
    remember({ doc: doc.id, drop: [r.highlight.id], add: S.marks.filter((m) => r.removed.includes(m.id)) });
    if (S.doc !== doc) return null;
    S.marks = S.marks.filter((m) => !r.removed.includes(m.id)).concat(r.highlight);
    r.removed.forEach((id) => S.anchors.delete(id));
    if (S.marking === p) S.markOn = r.highlight.id;
    placeMark(r.highlight);
    return r.highlight.id;
  }, (e) => { toast("Highlight not saved: " + e.message); return null; });
  S.marking = U.pending = p;
}

function placeMark(m) {
  if (isHtml()) { syncFrame(); return; }
  const A = anchor(m);
  if (A) { A.rects = rectsOf(rangeOf(A.P, A.a, A.b), A.P); S.anchors.set(m.id, A); }
  drawHighlights();
}

// A highlight clicked: the bar comes up beside it, to comment on it or take it away.
function targetMark(id, at) {
  const m = S.marks.find((x) => x.id === id), A = S.anchors.get(id);
  if (!m || !A) return;
  S.marking = Promise.resolve(id);
  S.markOn = id;
  S.sel = isHtml() ? { html: true, quote: m.quote, prefix: m.prefix || "", suffix: m.suffix || "", where: m.where || A.where || "",
    hash: m.hash || "", pos: m.pos || A.pos || 0, box: at } : { P: A.P, quote: m.quote, prefix: m.prefix || "", suffix: m.suffix || "", rects: A.rects, box: at };
  showBar(at);
  drawHighlights();
}

async function dropMark() {
  const p = S.marking, doc = S.doc;
  $("#selBar").hidden = true;
  S.sel = null;
  getSelection().removeAllRanges();
  if (isHtml()) { sendFrame({ type: "clear" }); H.sel = null; }
  const id = await p;
  if (S.marking === p) S.marking = S.markOn = null;
  if (!id || S.doc !== doc) { drawHighlights(); return; }
  try { await api(`/api/doc/${doc.id}/highlights/${id}`, { method: "DELETE" }); } catch (e) { toast("Not removed: " + e.message); }
  const m = S.marks.find((x) => x.id === id);
  if (m) remember({ doc: doc.id, drop: [], add: [m] });
  S.marks = S.marks.filter((m) => m.id !== id);
  S.anchors.delete(id);
  drawHighlights();
}

function clickHighlight(e) {
  const P = pageOf(e.target);
  if (!P) return false;
  const pr = P.div.getBoundingClientRect();
  const x = (e.clientX - pr.left) / S.scale, y = (e.clientY - pr.top) / S.scale;
  for (const c of S.comments) {
    const A = S.anchors.get(c.id);
    if (A && A.P === P && visible(c) && A.rects.some(([x0, y0, x1, y1]) => x >= x0 && x <= x1 && y >= y0 && y <= y1)) {
      setActive(c.id, false);
      return true;
    }
  }
  for (const m of S.marks) {
    const A = S.anchors.get(m.id);
    if (A && A.P === P && A.rects.some(([x0, y0, x1, y1]) => x >= x0 && x <= x1 && y >= y0 && y <= y1)) {
      targetMark(m.id, { left: e.clientX, right: e.clientX, top: e.clientY, bottom: e.clientY + 6 });
      return true;
    }
  }
  return false;
}

function openComposer() {
  const s = S.sel || currentSelection();
  if (!s) return;
  S.sel = s;
  $("#selBar").hidden = true;
  hidePeek();
  const cmp = $("#composer"), at = s.last || s.box;
  $("#cmpQuote").textContent = s.quote.length > 220 ? s.quote.slice(0, 220) + " …" : s.quote;
  $("#cmpText").value = "";
  cmp.hidden = false;
  const w = 340, h = cmp.offsetHeight || 180;
  cmp.style.left = Math.max(8, Math.min(window.innerWidth - w - 8, at.left)) + "px";
  cmp.style.top = (at.bottom + h + 12 < window.innerHeight ? at.bottom + 8 : Math.max(50, s.box.top - h - 8)) + "px";
  S.editing = true;
  $("#cmpText").focus();
}

function closeComposer() {
  $("#composer").hidden = true;
  S.editing = false;
  S.sel = S.marking = null;  // the highlight stays
  if (S.markOn) { S.markOn = null; drawHighlights(); }
  if (S.pendingRefresh) { S.pendingRefresh = false; refreshComments(); }
}

async function saveComposer() {
  const body = $("#cmpText").value.trim(), s = S.sel;
  if (!body || !s) return;
  const where = s.html ? { where: s.where, hash: s.hash, pos: s.pos } : { page: s.P.n, rects: s.rects };
  const hid = await S.marking;  // the highlight the selection made, or the one clicked
  const from = S.marks.find((m) => m.id === hid && m.quote === s.quote)?.id;  // a wider one (merged) stays
  try {
    const c = await api(`/api/doc/${S.doc.id}/comments`, { method: "POST",
      body: { ...where, quote: s.quote, prefix: s.prefix, suffix: s.suffix, body, author: S.author, highlight: from } });
    if (from) {
      S.marks = S.marks.filter((m) => m.id !== from);
      S.anchors.delete(from);
      U.undo = U.undo.filter((x) => !x.drop.includes(from));
    }
    closeComposer();
    getSelection().removeAllRanges();
    if (s.html) { sendFrame({ type: "clear" }); H.sel = null; }
    S.comments.push(c);
    S.active = c.id;
    updateComment(c);
    toast(c.src ? `Saved · ${c.src.file}:${c.src.line}` : "Saved");
  } catch (e) {
    toast("Not saved: " + e.message);
  }
}

// ------------------------------------------------------------------------------------------------- open a PDF
const B = { dir: "", parent: null, home: "", sel: null, entries: [], sort: localStorage.getItem("paper_review.browseSort") || "name" };

// The folder's entries in the chosen order: by name, or newest first ("recent"); folders before files either way.
function sortEntries(es) {
  const dirFirst = (a, b) => (a.kind === "dir") === (b.kind === "dir") ? 0 : a.kind === "dir" ? -1 : 1;
  const byName = (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true });
  return [...es].sort((a, b) => dirFirst(a, b) || (B.sort === "recent" && (b.mtime || 0) - (a.mtime || 0)) || byName(a, b));
}

// A file's time, for the list: the time of day for today's, else the date.
function whenStr(mtime) {
  const d = new Date(mtime * 1000), now = new Date();
  if (d.toDateString() === now.toDateString()) return "today " + d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return d.toLocaleDateString(undefined, { day: "numeric", month: "short", year: d.getFullYear() === now.getFullYear() ? undefined : "numeric" });
}

function setSort(s) {
  B.sort = s;
  localStorage.setItem("paper_review.browseSort", s);
  document.querySelectorAll("#openSort button").forEach((b) => b.classList.toggle("on", b.dataset.s === s));
  renderEntries();
}

function openDialog() {
  const dlg = $("#openDlg");
  if (dlg.open) return;
  $("#openKeep").checked = localStorage.getItem("paper_review.keep") !== "0";
  fillOpenDocs();
  dlg.showModal();
  browse(localStorage.getItem("paper_review.browseDir") || S.doc?.dir || "");
}

async function browse(dir) {
  let j;
  try { j = await api(`/api/browse?dir=${encodeURIComponent(dir)}`); } catch (e) {
    toast(e.message);
    if (!B.dir && dir) browse("");  // a remembered folder that is gone: start at home
    return;
  }
  Object.assign(B, { dir: j.dir, parent: j.parent, home: j.home, sel: null, entries: j.entries });
  localStorage.setItem("paper_review.browseDir", j.dir);
  $("#openPath").value = j.dir;
  $("#openGo").disabled = true;
  $("#openUp").disabled = !j.parent;
  $("#openList").scrollTop = 0;
  renderEntries();
}

function renderEntries() {
  const list = $("#openList"), was = B.sel;  // (a sort change keeps the file selected)
  B.sel = null;
  $("#openGo").disabled = true;
  if (!B.entries.length) { list.replaceChildren(el("p", "empty", "No folders, PDFs or HTML pages here.")); return; }
  list.replaceChildren(...sortEntries(B.entries).map((e) => {
    const path = (B.dir === "/" ? "" : B.dir) + "/" + e.name;
    const row = el("div", "ent " + e.kind);
    row.title = path;
    row.append(el("span", "nm", e.name));
    if (e.kind === "dir") { row.addEventListener("click", () => browse(path)); return row; }
    const info = el("span", "info");
    if (e.tex) info.append(el("span", "tex", ".tex beside it"), " · ");
    if (e.kind === "html") info.append("HTML page · ");
    if (e.comments) info.append("has comments · ");
    info.append(whenStr(e.mtime));
    row.append(info);
    if (path === was) { row.classList.add("on"); B.sel = path; $("#openGo").disabled = false; }
    row.addEventListener("click", () => {
      list.querySelectorAll(".ent.on").forEach((r) => r.classList.remove("on"));
      row.classList.add("on");
      B.sel = path;
      $("#openGo").disabled = false;
    });
    row.addEventListener("dblclick", () => { B.sel = path; openPicked(); });
    return row;
  }));
}

async function openPicked() {
  if (!B.sel) return;
  localStorage.setItem("paper_review.keep", $("#openKeep").checked ? "1" : "0");
  let r;
  try { r = await api("/api/docs", { method: "POST", body: { file: B.sel, keep: $("#openKeep").checked } }); } catch (e) {
    toast("Not opened: " + e.message);
    return;
  }
  $("#openDlg").close();
  if (!S.docs.some((d) => d.id === r.doc.id)) S.docs.push(r.doc);
  await openDoc(r.doc.id);
  toast(r.error || (r.kept ? "Opened, and kept in your document list" : "Opened"));
}

// The listed documents that are not open in a tab, at the top of the Open dialog: one click opens one again.
function fillOpenDocs() {
  const closed = S.docs.filter((d) => !S.tabs.includes(d.id));
  $("#openDocs").hidden = !closed.length;
  $("#openDocs .chips").replaceChildren(...closed.map((d) => {
    const b = el("button", "chip", tabLabel(d));
    b.title = d.name + (d.name.includes(d.file) ? "" : ` (${d.file})`);
    b.addEventListener("click", () => { $("#openDlg").close(); openDoc(d.id); });
    return b;
  }));
}

// ------------------------------------------------------------------------------------------------------- tabs
// One tab per open document. Closing a tab only closes it here: the document stays in the config's list, and the
// Open dialog offers it again. The open tabs are remembered (by name) for the next time.
const docById = (id) => S.docs.find((d) => d.id === id);
const tabLabel = (d) => (d.name.includes("/") ? d.name.split("/").slice(-2).join("/") : d.name);
const saveTabs = () => localStorage.setItem("paper_review.tabs", JSON.stringify(S.tabs.map((id) => docById(id)?.name)));

// The sidebar's list: every listed document; the one shown is marked, those open in a tab are brighter.
function renderDocList() {
  $("#docList").replaceChildren(...S.docs.map((d) => {
    const r = el("div", "doc" + (S.doc?.id === d.id ? " on" : "") + (S.tabs.includes(d.id) ? " tabbed" : ""));
    r.title = `${d.name}\n${d.dir}/${d.file}`;
    r.append(el("span", "sq " + d.kind), el("span", "nm", tabLabel(d)));
    r.addEventListener("click", () => S.doc?.id !== d.id && openDoc(d.id));
    return r;
  }));
}

const showGear = (on) => { $("#gear").hidden = !on; $("#gearBtn").classList.toggle("on", on); };
const showAuthor = () => { $("#authorLink").textContent = $("#navAuthor span").textContent = S.author; };
function askAuthor() {
  const a = prompt("Name to sign comments with:", S.author);
  if (a && a.trim()) { S.author = a.trim(); localStorage.setItem("paper_review.author", S.author); showAuthor(); }
}

function renderTabs() {
  renderDocList();
  $("#tabs").replaceChildren(...S.tabs.map((id) => {
    const d = docById(id);
    const t = el("div", "tab" + (S.doc?.id === id ? " on" : ""));
    t.title = `${d.name}\n${d.dir}/${d.file}`;
    const x = el("button", "x", "×");
    x.title = "Close";
    x.addEventListener("click", (e) => { e.stopPropagation(); closeTab(id); });
    t.append(el("span", "nm", tabLabel(d)), x);
    t.addEventListener("click", () => S.doc?.id !== id && openDoc(id));
    t.addEventListener("auxclick", (e) => { if (e.button === 1) { e.preventDefault(); closeTab(id); } });  // middle click
    return t;
  }));
  $("#tabs .tab.on")?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

function closeTab(id) {
  const i = S.tabs.indexOf(id);
  if (i < 0) return;
  S.tabs.splice(i, 1);
  saveTabs();
  if (S.doc?.id !== id) { renderTabs(); return; }
  const next = S.tabs[i] ?? S.tabs[i - 1];
  if (next !== undefined) openDoc(next); else showNone();
}

// No tab open: an empty viewer that says how to open one.
function showNone() {
  if (S.doc && (S.pages.length || H.frame)) localStorage.setItem("paper_review.view." + S.doc.name, JSON.stringify(saveView()));
  S.gen++;  // a PDF still laying out stops
  if (S.pdf) { S.pdf.destroy(); S.pdf = null; }
  closeFrame();
  hidePeek();
  closeAsk();
  Object.assign(S, { doc: null, pages: [], comments: [], marks: [], anchors: new Map(), active: null, sel: null, marking: null, markOn: null });
  $("#selBar").hidden = true;
  C.run = null;
  document.title = "Paper Review";
  $("#buildBtn").hidden = $("#srcToggle").hidden = $("#srcPane").hidden = $("#claudeSummary").hidden = true;
  $("#pages").replaceChildren(el("p", "start", "No document open. + (Ctrl+O) opens a PDF or an HTML page."));
  $("#counts").textContent = $("#fileName").textContent = $("#zoomVal").textContent = "";
  $("#list").replaceChildren();
  $("#exportLink").removeAttribute("href");
  showRun();
  renderTabs();
}

// ------------------------------------------------------------------------------------------------- Export PDF
// The comments under the filter, in a PDF. For a PDF: a copy with each one as a highlight annotation and its note,
// placed where its text is now (in PDF points, from the anchors). For an HTML page the server prints the page.
async function exportPdf() {
  const link = $("#exportPdf");
  if (link.dataset.busy || !S.doc) return;
  const shown = S.comments.filter(visible);
  if (!shown.length && !S.marks.length) { toast("Nothing to export: no comments under this filter, and no highlights."); return; }
  const body = { filter: S.filter };
  let gone = 0;
  if (!isHtml()) {
    body.items = [];
    for (const c of [...shown, ...S.marks]) {
      const A = S.anchors.get(c.id);
      if (!A) { gone += !c.id.startsWith("h"); continue; }
      const vp = A.P.page.getViewport({ scale: 1 });
      body.items.push({ id: c.id, page: A.P.n,
        rects: A.rects.map(([x0, y0, x1, y1]) => [...vp.convertToPdfPoint(x0, y1), ...vp.convertToPdfPoint(x1, y0)]) });
    }
  }
  link.dataset.busy = "1";
  link.textContent = isHtml() ? "PDF (printing…)" : "PDF…";
  try {
    const r = await fetch(`/api/doc/${S.doc.id}/export.pdf`, { method: "POST", body: JSON.stringify(body),
      headers: { "Content-Type": "application/json", "X-Review-Token": TOKEN } });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || r.statusText);
    const cd = r.headers.get("Content-Disposition") || "";
    const m = /filename\*=UTF-8''([^;]+)/.exec(cd), plain = /filename="([^"]+)"/.exec(cd);
    const name = m ? decodeURIComponent(m[1]) : plain ? plain[1] : "reviewed.pdf";
    const a = el("a");
    a.href = URL.createObjectURL(await r.blob());
    a.download = name;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    const n = +r.headers.get("X-Comments") || 0, nh = +r.headers.get("X-Highlights") || 0;
    toast(`Downloaded ${name}: ${plural(n, "comment")}` + (nh ? `, ${plural(nh, "highlight")}` : "") +
      (gone ? ` · ${gone} whose text is gone left out` : ""), 6000);
  } catch (e) {
    toast("Not exported: " + e.message, 6000);
  } finally {
    delete link.dataset.busy;
    link.textContent = "PDF";
  }
}

// ------------------------------------------------------------------------------------------------- Ask Claude
// The server runs Claude Code, which reads the document and all its comments and suggests a clearer version of each
// note it is asked about. A suggestion shows on its card, as the changes to the note, to use, edit or dismiss; it is
// never exported. The page follows the run in /state: reading, then the suggestions waiting for you.
const C = { run: null, scope: [], diff: new Map() };
const running = () => C.run?.state === "running";
const reading = (id) => running() && C.run.ids.includes(id);
const mmss = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;

function openAsk() {
  if (running()) return;
  C.scope = S.comments.filter(visible).sort((a, b) => sortKey(a) - sortKey(b)).map((c) => c.id);
  if (!C.scope.length) { toast("No comments under this filter."); return; }
  $("#claudeScope").textContent = `For the ${plural(C.scope.length, (S.filter === "all" ? "" : S.filter + " ") + "comment")}`;
  $("#claudeText").value = localStorage.getItem("paper_review.ask") || "";
  $("#claudeAsk").hidden = false;
  $("#claudeText").focus();
}

const closeAsk = () => { $("#claudeAsk").hidden = true; };

async function askClaude(ids, ask) {
  localStorage.setItem("paper_review.ask", ask);
  closeAsk();
  $("#claudeSummary").hidden = true;
  try {
    C.run = await api(`/api/doc/${S.doc.id}/claude`, { method: "POST", body: { ids, ask, author: S.author } });
  } catch (e) { toast("Claude not asked: " + e.message, 6000); return; }
  renderList();
}

// The status beside the button: reading (and for how long), else the suggestions waiting, else what went wrong.
function showRun() {
  const r = C.run, st = $("#claudeStatus");
  const n = S.comments.filter((c) => c.suggestion?.body).length;
  $("#claudeBtn").disabled = running();
  $("#claudeStop").hidden = !running();
  st.className = st.title = st.textContent = "";
  if (running()) {
    st.className = "run";
    st.textContent = `Claude is reading · ${plural(r.ids.length, "note")} · ${mmss(r.seconds || 0)}`;
  } else if (n) {
    st.className = "needs";
    st.textContent = `${plural(n, "suggestion")} to review`;
  } else if (r?.state === "error") {
    st.className = "err";
    st.textContent = st.title = "Claude stopped: " + r.error;
  }
  $("#claudeRow").hidden = !st.textContent;
}

function claudeDone(r) {
  if (r.state === "done") {
    toast(r.changed ? `Claude suggests changes to ${plural(r.changed, "note")}` + (r.same ? ` · ${r.same} clear as written` : "")
      : r.same ? "Claude would not change the notes: they are clear as written" : "Claude gave no suggestions", 7000);
    if (r.summary) { $("#claudeSummary .txt").textContent = r.summary; $("#claudeSummary").hidden = false; }
  } else if (r.state === "error") toast("Claude stopped: " + r.error, 8000);
  else toast("Claude stopped; the notes are as they were.");
  renderList();
}

// Word-level changes from a to b: [op, text] runs, op "=", "-" or "+"; and how many words both share.
function wordDiff(a, b) {
  const A = a.split(/(\s+)/).filter(Boolean), B = b.split(/(\s+)/).filter(Boolean);
  const words = (T) => T.filter((t) => t.trim()).length;
  const n = A.length, m = B.length;
  if (n * m > 250000) return { ops: [["-", a], ["+", b]], same: 0, a: words(A), b: words(B) };
  const L = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--) L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const ops = [];
  let same = 0;
  const push = (op, t) => {
    if (op === "=" && t.trim()) same++;
    const l = ops[ops.length - 1];
    if (l && l[0] === op) l[1] += t; else ops.push([op, t]);
  };
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) { push("=", A[i]); i++; j++; }
    else if (L[i + 1][j] >= L[i][j + 1]) push("-", A[i++]);
    else push("+", B[j++]);
  }
  while (i < n) push("-", A[i++]);
  while (j < m) push("+", B[j++]);
  return { ops, same, a: words(A), b: words(B) };
}

// Claude's suggestion on a card: what it changes (an edit) or its text (a rewrite), why, and Use it / Edit / Dismiss.
function suggestion(c, cardDiv) {
  const s = c.suggestion, box = el("div", "suggest");
  const D = wordDiff(c.body, s.body);
  const diff = C.diff.get(c.id) ?? D.same >= 0.5 * Math.max(D.a, D.b);
  const head = el("div", "sHead");
  head.append(el("span", "who", "Claude suggests"));
  if (s.base != null && s.base !== c.body) head.append(el("span", "tag", "made for an earlier note"));
  head.append(el("span", "spacer"));
  const tog = el("button", "link", diff ? "Show text" : "Show changes");
  tog.addEventListener("click", (e) => { e.stopPropagation(); C.diff.set(c.id, !diff); renderList(); });
  head.append(tog);
  const txt = el("div", "sText");
  if (diff) for (const [op, t] of D.ops) txt.append(op === "=" ? t : el(op === "+" ? "ins" : "del", "", t));
  else txt.textContent = s.body;
  box.append(head, txt);
  if (s.why) box.append(el("div", "why", s.why));
  const acts = el("div", "actions");
  const patch = (body) => api(`/api/doc/${S.doc.id}/comments/${c.id}`, { method: "PATCH", body: { ...body, suggestion: null } });
  const btn = (label, fn, cls) => {
    const b = el("button", cls || "", label);
    b.addEventListener("click", async (e) => {
      e.stopPropagation();
      try { await fn(); } catch (err) { toast("Not saved: " + err.message); }
    });
    acts.append(b);
  };
  btn("Use it", async () => updateComment(await patch({ body: s.body })), "primary");
  btn("Edit", () => editor(cardDiv, s.body, "Save", async (t) => updateComment(await patch({ body: t }))));
  btn("Dismiss", async () => updateComment(await patch({})));
  box.append(acts);
  return box;
}

// ------------------------------------------------------------------------------------------ documents and reloads
async function loadComments() {
  const j = await api(`/api/doc/${S.doc.id}/comments`);
  S.comments = j.comments || [];
  S.marks = j.highlights || [];
  S.state.comments_mtime = j.comments_mtime;
}

async function refreshComments() {
  if (S.editing) { S.pendingRefresh = true; return; }
  await loadComments();
  anchorAll();
  drawHighlights();
  renderList();
}

async function loadPdf() {
  const data = await (await fetch(`/api/doc/${S.doc.id}/pdf`, { cache: "no-store" })).arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data }).promise;
  const old = S.pdf;
  S.pdf = pdf;
  if (old) old.destroy();
}

async function openDoc(id) {
  if (S.doc && (S.pages.length || H.frame)) localStorage.setItem("paper_review.view." + S.doc.name, JSON.stringify(saveView()));
  S.doc = S.docs.find((d) => d.id === id);
  localStorage.setItem("paper_review.doc", S.doc.name);
  if (!S.tabs.includes(id)) {  // a new tab, beside the current one
    const at = S.tabs.indexOf(S.prevTab);
    S.tabs.splice(at < 0 ? S.tabs.length : at + 1, 0, id);
    saveTabs();
  }
  S.prevTab = id;
  renderTabs();
  document.title = `${S.doc.name} · Paper Review`;
  hidePeek();
  Object.assign(S, { sel: null, marking: null, markOn: null });
  $("#selBar").hidden = true;
  $("#fileName").textContent = S.doc.comments_file;
  $("#exportLink").href = `/api/doc/${id}/export.md`;
  $("#buildBtn").hidden = !S.doc.can_build;
  $("#srcToggle").hidden = !S.doc.has_src;
  $("#srcPane").hidden = true;
  $("#srcToggle").classList.remove("on");
  S.active = null;
  S.state = await api(`/api/doc/${id}/state`);
  S.boot = S.state.boot;
  C.run = S.state.claude || null;
  closeAsk();
  $("#claudeSummary").hidden = true;
  let view = null;
  try { view = JSON.parse(localStorage.getItem("paper_review.view." + S.doc.name)); } catch {}
  if (isHtml()) {
    S.gen++;  // a PDF still laying out stops
    if (S.pdf) { S.pdf.destroy(); S.pdf = null; }
    S.pages = [];
    $("#pages").replaceChildren();
    S.fit = true;
    S.scale = 1;
    $("#zoomVal").textContent = "100%";
    await loadComments();
    openFrame(view);
    renderList();
  } else {
    closeFrame();
    await loadPdf();
    await loadComments();
    await layoutPages(view);
  }
  $("#status").textContent = "";
}

async function poll() {
  if (!S.doc) return;
  const doc = S.doc;
  let st;
  try { st = await api(`/api/doc/${doc.id}/state`); } catch { $("#status").textContent = "server not reachable"; return; }
  if (S.doc !== doc) return;  // another document opened meanwhile
  $("#status").textContent = $("#status").textContent === "server not reachable" ? "" : $("#status").textContent;
  if (st.boot && S.boot && st.boot !== S.boot && !S.editing) {  // the server restarted (an update): its list may differ
    location.reload();
    return;
  }
  const was = C.run;
  C.run = st.claude || null;
  if (was?.state === "running" && C.run && !running()) claudeDone(C.run);
  else showRun();
  if (st.mtime !== S.state.mtime && st.mtime && isHtml()) {
    S.state.mtime = st.mtime;
    await loadComments();
    openFrame(saveView());
    const t = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    $("#status").textContent = `Page reloaded ${t}`;
    toast("New version of the page loaded");
  } else if (st.mtime !== S.state.mtime && st.mtime) {
    S.state.mtime = st.mtime;
    const view = saveView();
    await loadPdf();
    await loadComments();
    await layoutPages(view);
    const lost = S.comments.filter((c) => !S.anchors.has(c.id)).length;
    const t = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    $("#status").textContent = `PDF reloaded ${t}`;
    toast(`New PDF loaded${lost ? ` · ${lost} comment(s) whose text is gone` : ""}`);
  } else if (st.comments_mtime !== S.state.comments_mtime) {
    S.state.comments_mtime = st.comments_mtime;
    refreshComments();
  }
}

function zoom(f) {
  if (!S.doc) return;
  if (isHtml()) {  // the page's own CSS zoom, 100% for Fit
    S.fit = f === 0;
    S.scale = f === 0 ? 1 : Math.max(0.4, Math.min(3, S.scale * f));
    $("#zoomVal").textContent = Math.round(S.scale * 100) + "%";
    sendFrame({ type: "zoom", z: S.scale });
    return;
  }
  const view = saveView();
  if (f === 0) S.fit = true;
  else { S.fit = false; S.scale = Math.max(0.4, Math.min(4, S.scale * f)); }
  layoutPages(view);
}

async function init() {
  const j = await api("/api/docs");
  S.docs = j.docs;
  S.author = localStorage.getItem("paper_review.author") || j.author;
  showAuthor();
  $("#openBtn").addEventListener("click", openDialog);
  $("#navOpen").addEventListener("click", openDialog);
  const wco = navigator.windowControlsOverlay;  // installed, its title bar hidden (˄): the tabs are the title bar
  if (wco) {
    const f = () => document.body.classList.toggle("wco", wco.visible);
    f();
    wco.addEventListener("geometrychange", f);
  }
  const nav = (on) => {  // the sidebar, or not (its button then sits left of the tabs)
    document.body.classList.toggle("noNav", !on);
    $("#navShow").hidden = on;
    localStorage.setItem("paper_review.nav", on ? "1" : "0");
  };
  nav(localStorage.getItem("paper_review.nav") !== "0");
  $("#navHide").addEventListener("click", () => nav(false));
  $("#navShow").addEventListener("click", () => nav(true));
  $("#gearBtn").addEventListener("click", (e) => { e.stopPropagation(); showGear($("#gear").hidden); });
  document.addEventListener("mousedown", (e) => { if (!e.target.closest("#gear, #gearBtn")) showGear(false); });
  $("#focusBtn").addEventListener("click", () => showGear(false));
  $("#navAuthor").addEventListener("click", askAuthor);
  $("#openUp").addEventListener("click", () => B.parent && browse(B.parent));
  document.querySelectorAll("#openSort button").forEach((b) => b.addEventListener("click", () => setSort(b.dataset.s)));
  setSort(B.sort);
  $("#openHome").addEventListener("click", () => browse(B.home || ""));
  $("#openCancel").addEventListener("click", () => $("#openDlg").close());
  $("#openGo").addEventListener("click", openPicked);
  $("#openPath").addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    const v = $("#openPath").value.trim();
    if (/\.(pdf|html?)$/i.test(v)) { B.sel = v; openPicked(); } else browse(v);
  });
  $("#openDlg").addEventListener("keydown", (e) => {
    if (e.target.closest("input, button")) return;
    if (e.key === "Backspace" && B.parent) { e.preventDefault(); browse(B.parent); }
    else if (e.key === "Enter" && B.sel) { e.preventDefault(); openPicked(); }
  });
  $("#exportPdf").addEventListener("click", (e) => { e.preventDefault(); exportPdf(); });
  $("#claudeBtn").addEventListener("click", () => ($("#claudeAsk").hidden ? openAsk() : closeAsk()));
  $("#claudeGo").addEventListener("click", () => askClaude(C.scope, $("#claudeText").value.trim()));
  $("#claudeCancel").addEventListener("click", closeAsk);
  $("#claudeText").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) askClaude(C.scope, $("#claudeText").value.trim());
    if (e.key === "Escape") closeAsk();
  });
  $("#claudeStop").addEventListener("click", async (e) => {
    e.preventDefault();
    try { await api(`/api/doc/${S.doc.id}/claude`, { method: "DELETE" }); } catch (err) { toast("Not stopped: " + err.message); }
  });
  $("#claudeSummary button").addEventListener("click", () => { $("#claudeSummary").hidden = true; });
  $("#zoomIn").addEventListener("click", () => zoom(1.15));
  $("#zoomOut").addEventListener("click", () => zoom(1 / 1.15));
  $("#zoomFit").addEventListener("click", () => zoom(0));
  $("#filters").addEventListener("click", (e) => {
    const f = e.target.dataset?.f;
    if (!f) return;
    S.filter = f;
    document.querySelectorAll("#filters button").forEach((b) => b.classList.toggle("on", b.dataset.f === f));
    drawHighlights();
    renderList();
  });
  $("#authorLink").addEventListener("click", (e) => { e.preventDefault(); askAuthor(); });
  $("#srcToggle").addEventListener("click", () => {
    const pane = $("#srcPane");
    if (!pane.hidden) { pane.hidden = true; $("#srcToggle").classList.remove("on"); return; }
    const c = S.comments.find((x) => x.id === S.active);
    if (c?.src) showSource(c.src); else { pane.hidden = false; $("#srcToggle").classList.add("on"); }
  });
  $("#srcClose").addEventListener("click", () => { $("#srcPane").hidden = true; $("#srcToggle").classList.remove("on"); });
  $("#buildBtn").addEventListener("click", async () => {
    const b = $("#buildBtn");
    b.disabled = true;
    b.textContent = "Building…";
    try {
      const r = await api(`/api/doc/${S.doc.id}/build`, { method: "POST" });
      if (r.code === 0) toast("Build finished; the new PDF loads in a moment.");
      else { $("#buildLog pre").textContent = `exit ${r.code}\n\n${r.tail}`; $("#buildLog").showModal(); }
    } catch (e) { toast("Build failed: " + e.message); }
    b.disabled = false;
    b.textContent = "Rebuild";
  });
  $("#selBar").addEventListener("mousedown", (e) => e.preventDefault());  // the selection stays
  $("#selComment").addEventListener("click", openComposer);
  $("#selDrop").addEventListener("click", dropMark);
  $("#cmpSave").addEventListener("click", saveComposer);
  $("#cmpCancel").addEventListener("click", closeComposer);
  $("#cmpText").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) saveComposer();
    if (e.key === "Escape") closeComposer();
  });
  $("#focusBtn").addEventListener("click", () => setFocus(true));
  $("#hudExit").addEventListener("click", () => setFocus(false));
  document.addEventListener("mouseup", onMouseUp);
  document.addEventListener("keydown", (e) => { if (!e.target.closest("textarea, input, select")) onKey(e); });
  window.addEventListener("message", onFrameMessage);
  let st = 0;
  $("#viewer").addEventListener("scroll", () => {
    $("#selBar").hidden = true;
    if (!st) st = requestAnimationFrame(() => { st = 0; placePeek(); updateHud(); });
  }, { passive: true });
  window.addEventListener("resize", placePeek);
  if (S.focus) setFocus(true);
  let rt, lastW = $("#viewer").clientWidth;  // re-fit when the viewer's width changes (window, source pane)
  new ResizeObserver(() => {
    const w = $("#viewer").clientWidth;
    if (Math.abs(w - lastW) < 8) return;
    lastW = w;
    clearTimeout(rt);
    rt = setTimeout(() => (isHtml() ? applyRoom() : S.fit && S.pdf && zoom(0)), 200);
  }).observe($("#viewer"));
  window.addEventListener("beforeunload", () => S.doc && localStorage.setItem("paper_review.view." + S.doc.name, JSON.stringify(saveView())));
  // the tabs open last time (all the listed documents the first time), then the document read last
  let names = null;
  try { names = JSON.parse(localStorage.getItem("paper_review.tabs")); } catch {}
  S.tabs = Array.isArray(names) ? names.map((n) => S.docs.find((d) => d.name === n)?.id).filter((id) => id !== undefined)
    : S.docs.map((d) => d.id);
  const last = S.docs.find((d) => d.name === localStorage.getItem("paper_review.doc") && S.tabs.includes(d.id)) || docById(S.tabs[0]);
  if (last) await openDoc(last.id);
  else {  // nothing open: say so, and offer the folders (and the listed documents)
    showNone();
    openDialog();
  }
  setInterval(poll, 2000);
}

// The app's keys, from this window or passed on by the page's frame (which then has the keyboard).
function onKey(e) {
  if (document.querySelector("dialog[open]")) return;
  const k = e.key.toLowerCase(), plain = !e.ctrlKey && !e.metaKey && !e.altKey;
  const ctrl = (e.ctrlKey || e.metaKey) && !e.altKey;
  if (k === "o" && ctrl) { e.preventDefault(); openDialog(); }
  else if ((k === "z" || k === "y") && ctrl && S.doc) { e.preventDefault(); undo(k === "y" || e.shiftKey); }
  else if (k === "c" && plain && (currentSelection() || (S.marking && !$("#selBar").hidden))) { e.preventDefault(); openComposer(); }
  else if ((e.key === "Delete" || e.key === "Backspace") && plain && S.marking && !$("#selBar").hidden) { e.preventDefault(); dropMark(); }
  else if (k === "f" && plain) setFocus(!S.focus);
  else if (k === "n" && plain) stepComment(1);
  else if (k === "p" && plain) stepComment(-1);
  else if (e.key === "Escape") { if (!$("#selBar").hidden) dropTarget(); else if (!$("#gear").hidden) showGear(false); else if (!$("#peek").hidden) hidePeek(); else if (S.focus) setFocus(false); }
  else if (e.key === "+" || e.key === "=") zoom(1.15);
  else if (e.key === "-") zoom(1 / 1.15);
  else if (e.key === "0") zoom(0);
}

// ---------------------------------------------------------------------------------------------- an HTML page
// The page shows in a frame sandboxed to scripts only: they run, in an origin of their own, so they cannot read
// this window, its token or the API. static/frame.js, which the server adds to the page, anchors and highlights the
// comments there and reports selections, clicks, the app's keys, links and the reader's place by postMessage; this
// window sends it the comments to show. Messages are taken only from that frame, and only as data.
const H = { frame: null, ready: false, anchored: false, view: null, sel: null, y: 0, hash: "", where: "", pos: null, rect: null };

function openFrame(view) {
  closeFrame();
  const f = el("iframe", "htmlDoc");
  f.setAttribute("sandbox", "allow-scripts");
  f.title = S.doc.name;
  const hash = typeof view?.hash === "string" && view.hash.startsWith("#") ? view.hash : "";
  f.src = `/api/doc/${S.doc.id}/view/${encodeURIComponent(S.doc.file)}${hash}`;
  Object.assign(H, { frame: f, ready: false, anchored: false, view, sel: null, y: view?.y || 0, hash, where: "", pos: null, rect: null });
  S.anchors = new Map();
  $("#pages").hidden = true;
  $("#viewer").append(f);
  applyRoom();
}

function closeFrame() {
  H.frame?.remove();
  Object.assign(H, { frame: null, ready: false, anchored: false, sel: null });
  $("#pages").hidden = false;
}

function sendFrame(m) {
  if (H.frame && H.ready) H.frame.contentWindow.postMessage({ paperReview: 1, ...m }, "*");
}

// The comments to anchor and draw (no bodies or authors: the page has no need of them), once per turn of the loop.
function syncFrame() {
  if (syncFrame.queued) return;
  syncFrame.queued = true;
  queueMicrotask(() => {
    syncFrame.queued = false;
    sendFrame({ type: "comments", active: S.active, comments: [...S.comments.map((c) => ({ id: c.id, quote: c.quote,
      prefix: c.prefix || "", suffix: c.suffix || "", hash: c.hash || "", status: c.status, show: visible(c) })),
      ...S.marks.map((m) => ({ id: m.id, quote: m.quote, prefix: m.prefix || "", suffix: m.suffix || "", hash: m.hash || "",
        mark: true, show: true }))] });
  });
}

const num = (v) => (Number.isFinite(v) ? v : 0);
const box = (b) => b && typeof b === "object" ? { left: num(b.left), top: num(b.top), right: num(b.right), bottom: num(b.bottom) } : null;
const str = (v) => (typeof v === "string" ? v : "");

function onFrameMessage(e) {
  if (!H.frame || e.source !== H.frame.contentWindow || !e.data?.paperReview) return;
  const m = e.data;
  if (m.type === "ready") {
    H.ready = true;
    H.hash = str(m.hash);
    syncFrame();
    if (S.scale !== 1) sendFrame({ type: "zoom", z: S.scale });
    if (H.view?.y) sendFrame({ type: "restore", y: num(H.view.y) });
    H.view = null;
  } else if (m.type === "anchors") {
    S.anchors = new Map();
    for (const [id, a] of Object.entries(m.anchors || {}))
      S.anchors.set(id, { html: true, exact: !!a?.exact, pos: num(a?.pos), where: str(a?.where) });
    H.anchored = true;
    renderList();
    placePeek();
  } else if (m.type === "selection") {
    if (!$("#composer").hidden) return;  // (text selected while writing a comment stays unmarked)
    const fr = H.frame.getBoundingClientRect(), z = S.scale;
    const out = (b) => b && { left: fr.left + b.left * z, right: fr.left + b.right * z, top: fr.top + b.top * z, bottom: fr.top + b.bottom * z };
    if (m.none) {
      H.sel = null;
      dropTarget();
      const x = fr.left + num(m.x) * z, y = fr.top + num(m.y) * z;
      if (m.hit && S.comments.some((c) => c.id === m.hit) && S.anchors.has(m.hit)) setActive(m.hit, false);
      else if (m.hit && S.marks.some((c) => c.id === m.hit)) targetMark(m.hit, { left: x, right: x, top: y, bottom: y + 6 });
      else hidePeek();
      return;
    }
    const merge = Array.isArray(m.merge) ? m.merge.filter((id) => S.marks.some((c) => c.id === id)) : [];
    const u = merge.length && m.markAs && typeof m.markAs === "object" ? m.markAs : null;
    H.sel = S.sel = { html: true, quote: str(m.quote), prefix: str(m.prefix), suffix: str(m.suffix), where: str(m.where),
      hash: str(m.hash), pos: num(m.pos), box: out(box(m.box)), last: out(box(m.last)), merge,
      markAs: u && str(u.quote).trim() ? { quote: str(u.quote), prefix: str(u.prefix), suffix: str(u.suffix), pos: num(u.pos) } : null };
    if (!H.sel.quote.trim()) { H.sel = null; return; }
    showBar(H.sel.last || H.sel.box);
    markSelection(H.sel);
  } else if (m.type === "scroll") {
    const r = box(m.rect), z = S.scale;
    if (num(m.y) !== H.y) $("#selBar").hidden = true;  // (it reports its place after each redraw too)
    Object.assign(H, { y: num(m.y), hash: str(m.hash), where: str(m.where), pos: Number.isFinite(m.pos) ? m.pos : null,
      rect: r && { left: r.left * z, top: r.top * z, right: r.right * z, bottom: r.bottom * z } });
    placePeek();
    updateHud();
  } else if (m.type === "key") {
    onKey({ key: str(m.key), ctrlKey: !!m.ctrl, metaKey: !!m.meta, altKey: !!m.alt, shiftKey: !!m.shift, preventDefault() {} });
  } else if (m.type === "link") {
    let u;
    try { u = new URL(str(m.href)); } catch { return; }
    if (!/^https?:$/.test(u.protocol) || u.origin === location.origin) toast(`Not opened here: ${u.pathname.split("/").pop() || u.href}`);
    else window.open(u.href, "_blank", "noopener");
  }
}

init().catch((e) => { document.body.prepend(el("pre", "", "paper_review failed to start: " + e.message)); console.error(e); });
