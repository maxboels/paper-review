"""Unit checks of paper_review's server side: the source lookup, the comment API, HTML pages (served sandboxed, with
their files), the config file and the desktop app's server check; writes only below a temp dir.

Run: python3 test_paper_review.py
(The page itself was checked in headless Chromium on 6 Dec 2026: select, comment, reply from the command line,
source pane, reload after a rebuild, zoom, a comment saved on the wrong page and one whose text is gone. HTML pages
on 7 Dec 2026, on a 19-route dashboard with 53 videos: the sandbox (no parent access, no token), comments on two
routes and in a closed <details>, a card click going back to its route and opening the <details>, N in the frame,
focus with the card beside the passage, zoom, an external link, a CLI reply, a reload after the file changed, and a
PDF opened after it.)
"""
import http.server
import json
import os
import sys
import tempfile
import threading
import unittest
import urllib.error
import zlib
import urllib.request
from unittest import mock
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import paper_review as review  # noqa: E402

TEX_A = r"""% a comment line that must not match
\section{Results}\label{sec:results}
(b) One reading per period (\SI{0.2}{\second}) instead of one per second: the pendulum then swings by
millimetres before the logger records it, and we expect the error to shrink.
"""
TEX_B = r"""\begin{abstract}
A thermometer that reports only when the temperature crosses a threshold turns each reading into a sampled event,
and a first-order fit cannot tell how often the next one will arrive.
\end{abstract}
"""


class Lookup(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = Path(tempfile.mkdtemp(prefix="paper-review-test-"))
        (cls.tmp / "sections").mkdir()
        (cls.tmp / "sections/08.tex").write_text(TEX_A)
        (cls.tmp / "sections/00.tex").write_text(TEX_B)
        (cls.tmp / "main.pdf").write_bytes(b"%PDF-1.4\n%stub\n")
        cls.doc = review.Doc(0, cls.tmp / "main.pdf")

    def test_words_join_hyphens_both_sides(self):
        self.assertEqual(review.pdf_words("the first- order milli- metres"), ["the", "firstorder", "millimetres"])
        self.assertEqual(review.tex_words(r"the first-order \emph{millimetres} % gone"), ["the", "firstorder", "millimetres"])

    def test_locate_across_a_pdf_line_break(self):
        s = self.doc.locate("the pendulum then swings by milli- metres before the logger")
        self.assertEqual((s["file"], s["line"], s["end_line"], s["match"]), ("sections/08.tex", 3, 4, 1.0))

    def test_locate_a_short_quote_with_context(self):
        s = self.doc.locate("sampled event", prefix="crosses a threshold turns each reading into a", suffix="and a first")
        self.assertEqual((s["file"], s["line"]), ("sections/00.tex", 2))

    def test_no_match(self):
        self.assertIsNone(self.doc.locate("nothing of this sentence appears in any source file at all"))

    def test_source_stays_inside_the_root(self):
        self.assertIsNone(self.doc.source("../../etc/passwd"))
        self.assertEqual(self.doc.source("sections/08.tex")["lines"][1], r"\section{Results}\label{sec:results}")


class Api(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = Path(tempfile.mkdtemp(prefix="paper-review-api-"))
        (cls.tmp / "a.tex").write_text(TEX_A)
        (cls.tmp / "a.pdf").write_bytes(b"%PDF-1.4\n%stub\n")
        review.Handler.docs = [review.Doc(0, cls.tmp / "a.pdf")]
        review.Handler.author = "tester"
        review.Handler.token = "t0k"
        review.Handler.config_path = cls.tmp / "config.json"
        cls.srv = review.Server(("127.0.0.1", 0), review.Handler)
        cls.url = f"http://127.0.0.1:{cls.srv.server_address[1]}"
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()

    def call(self, method, path, body=None, token="t0k"):
        req = urllib.request.Request(self.url + path, method=method, data=json.dumps(body or {}).encode(),
                                     headers={"Content-Type": "application/json", "X-Review-Token": token})
        try:
            with urllib.request.urlopen(req) as r:
                return r.status, json.loads(r.read())
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read())

    def test_round_trip(self):
        self.assertEqual(self.call("POST", "/api/doc/0/comments", {"quote": "x", "body": "y"}, token="bad")[0], 403)
        code, c = self.call("POST", "/api/doc/0/comments", {"page": 1, "quote": "the pendulum then swings by",
                                                             "body": "Give the period in seconds."})
        self.assertEqual(code, 200)
        self.assertEqual((c["author"], c["status"], c["src"]["line"]), ("tester", "open", 3))
        code, c = self.call("POST", f"/api/doc/0/comments/{c['id']}/replies", {"body": "Done.", "author": "claude"})
        self.assertEqual(c["replies"][0]["author"], "claude")
        code, c = self.call("PATCH", f"/api/doc/0/comments/{c['id']}", {"status": "resolved"})
        on_disk = json.loads((self.tmp / "a.comments.json").read_text())
        self.assertEqual(on_disk["comments"][0]["status"], "resolved")
        self.assertEqual(self.call("DELETE", f"/api/doc/0/comments/{c['id']}")[0], 200)
        self.assertEqual(json.loads((self.tmp / "a.comments.json").read_text())["comments"], [])

    def test_highlights(self):
        """A selection kept as a highlight, one that overlaps it replacing it, a comment taking its place."""
        hl = lambda b: self.call("POST", "/api/doc/0/highlights", b)
        self.assertEqual(hl({"page": 1, "quote": "  "})[0], 400)
        code, r = hl({"page": 1, "quote": "the pendulum", "rects": [[1, 2, 3, 4]]})
        self.assertEqual((code, r["removed"], r["highlight"]["id"][0], r["highlight"]["author"]), (200, [], "h", "tester"))
        h1 = r["highlight"]["id"]
        _, r = hl({"page": 1, "quote": "the pendulum then swings", "merge": [h1, "nope"]})
        self.assertEqual(r["removed"], [h1])
        h2 = r["highlight"]["id"]
        _, r = hl({"page": 2, "quote": "elsewhere", "merge": "not a list"})
        h3 = r["highlight"]["id"]
        _, got = self.call("GET", "/api/doc/0/comments")
        self.assertEqual([h["id"] for h in got["highlights"]], [h2, h3])
        self.assertEqual(self.call("DELETE", f"/api/doc/0/highlights/{h3}")[0], 200)
        self.assertEqual(self.call("DELETE", f"/api/doc/0/highlights/{h3}")[0], 404)
        # undo the merge: h2 goes, h1 comes back as it was (an id already there, or junk, is not added)
        _, got = self.call("GET", "/api/doc/0/comments")
        old = {"id": h1, "created": "2026-12-07T10:00:00", "author": "tester", "quote": "the pendulum", "page": 1,
               "rects": [[1, 2, 3, 4]], "x": "dropped"}
        _, r = self.call("POST", "/api/doc/0/highlights/swap", {"drop": [h2], "add": [old, old, {"id": "c1", "quote": "q"}]})
        self.assertEqual((r["removed"], [h["id"] for h in r["added"]], "x" in r["added"][0]), ([h2], [h1], False))
        _, r = self.call("POST", "/api/doc/0/highlights/swap", {"drop": [h1], "add": got["highlights"][:1]})   # redo
        self.assertEqual((r["removed"], [h["id"] for h in r["added"]]), ([h1], [h2]))
        _, c = self.call("POST", "/api/doc/0/comments", {"page": 1, "quote": "the pendulum then swings", "body": "Say by how much.",
                                                         "highlight": h2})
        on_disk = json.loads((self.tmp / "a.comments.json").read_text())
        self.assertEqual((on_disk["highlights"], [x["id"] for x in on_disk["comments"]]), ([], [c["id"]]))
        self.call("DELETE", f"/api/doc/0/comments/{c['id']}")

    def test_only_pages_addressed_to_this_machine(self):
        req = urllib.request.Request(self.url + "/api/docs", headers={"Host": "attacker.example:80"})
        with self.assertRaises(urllib.error.HTTPError) as e:
            urllib.request.urlopen(req)
        self.assertEqual(e.exception.code, 421)

    def test_server_check_finds_ours(self):
        self.assertIs(review.server_up(self.srv.server_address[1]), True)

    def test_browse_a_folder(self):
        lib = self.tmp / "library"
        (lib / "drafts").mkdir(parents=True)
        (lib / ".hidden").mkdir()
        (lib / "b.pdf").write_bytes(b"%PDF-1.4\n")
        (lib / "b.tex").write_text("x")
        (lib / "notes.txt").write_text("x")
        self.assertEqual(self.call("GET", f"/api/browse?dir={lib}", token="")[0], 403)
        code, j = self.call("GET", f"/api/browse?dir={lib}")
        self.assertEqual((code, j["dir"], j["parent"]), (200, str(lib.resolve()), str(lib.resolve().parent)))
        self.assertEqual([(e["name"], e["kind"]) for e in j["entries"]], [("drafts", "dir"), ("b.pdf", "pdf")])
        self.assertTrue(j["entries"][1]["tex"])
        self.assertEqual(self.call("GET", f"/api/browse?dir={lib}/nowhere")[0], 400)

    def test_open_and_keep_a_pdf(self):
        new = self.tmp / "other" / "c.pdf"
        new.parent.mkdir()
        new.write_bytes(b"%PDF-1.4\n")
        self.assertEqual(self.call("POST", "/api/docs", {"pdf": str(self.tmp / "a.tex")})[0], 400)
        code, r = self.call("POST", "/api/docs", {"pdf": str(new), "keep": True})
        self.assertEqual((code, r["kept"], r["doc"]["dir"]), (200, True, str(new.parent.resolve())))
        self.assertEqual(review.Handler.docs[r["doc"]["id"]].path, new.resolve())
        code, again = self.call("POST", "/api/docs", {"pdf": str(new), "keep": True})
        self.assertEqual((again["doc"]["id"], again["kept"]), (r["doc"]["id"], False))
        cfg = json.loads((self.tmp / "config.json").read_text())
        self.assertEqual(cfg["documents"], [{"pdf": str(new)}])

    def test_state_names_the_server_start(self):
        code, st = self.call("GET", "/api/doc/0/state")
        self.assertEqual((code, st["boot"]), (200, review.Handler.boot))


class Html(unittest.TestCase):
    """An HTML page: served with frame.js added and a sandbox header, its files beside it, comments with a heading."""

    @classmethod
    def setUpClass(cls):
        cls.tmp = Path(tempfile.mkdtemp(prefix="paper-review-html-"))
        cls.site = cls.tmp / "site"
        (cls.site / "assets").mkdir(parents=True)
        (cls.site / "index.html").write_text("<!doctype html><html><body><h2>Results</h2><p>It holds.</p>"
                                             "<video src='assets/v.mp4'></video></body></html>")
        (cls.site / "assets/v.mp4").write_bytes(bytes(range(256)) * 4)
        (cls.site / ".env").write_text("SECRET=1")
        (cls.tmp / "outside.txt").write_text("not served")
        review.Handler.docs = [review.Doc(0, cls.site / "index.html")]
        review.Handler.token = "t0k"
        review.Handler.config_path = cls.tmp / "config.json"
        cls.srv = review.Server(("127.0.0.1", 0), review.Handler)
        cls.url = f"http://127.0.0.1:{cls.srv.server_address[1]}"
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()

    def get(self, path, headers=None):
        req = urllib.request.Request(self.url + path, headers=headers or {})
        try:
            with urllib.request.urlopen(req) as r:
                return r.status, r.headers, r.read()
        except urllib.error.HTTPError as e:
            return e.code, e.headers, e.read()

    def test_doc(self):
        d = review.Handler.docs[0]
        self.assertEqual((d.kind, d.comments_path.name, d.build, d.src_root), ("html", "index.comments.json", None, None))
        self.assertEqual(d.info()["file"], "index.html")

    def test_page_comes_sandboxed_with_the_frame_script(self):
        code, h, body = self.get("/api/doc/0/view/index.html")
        self.assertEqual(code, 200)
        self.assertEqual(h["Content-Security-Policy"], "sandbox allow-scripts")
        self.assertIn(b"paperReview", body)
        self.assertLess(body.index(b"paperReview"), body.index(b"</body>"))
        self.assertEqual(self.get("/api/doc/0/pdf")[0], 404)

    def test_its_files_and_nothing_else(self):
        code, h, body = self.get("/api/doc/0/view/assets/v.mp4")
        self.assertEqual((code, h["Content-Type"], len(body)), (200, "video/mp4", 1024))
        self.assertEqual(h["Content-Security-Policy"], "sandbox allow-scripts")
        for bad in (".env", "../outside.txt", "%2E%2E/outside.txt", "assets/../../outside.txt", "nowhere.png"):
            self.assertEqual(self.get("/api/doc/0/view/" + bad)[0], 404, bad)

    def test_byte_ranges_for_video(self):
        code, h, body = self.get("/api/doc/0/view/assets/v.mp4", {"Range": "bytes=10-19"})
        self.assertEqual((code, h["Content-Range"], body), (206, "bytes 10-19/1024", bytes(range(10, 20))))
        code, h, body = self.get("/api/doc/0/view/assets/v.mp4", {"Range": "bytes=-4"})
        self.assertEqual((code, body), (206, bytes(range(252, 256))))
        self.assertEqual(self.get("/api/doc/0/view/assets/v.mp4", {"Range": "bytes=2000-"})[0], 416)
        self.assertEqual(review.byte_range("bytes=0-", 50 << 20), (0, review.RANGE_CHUNK - 1))

    def test_comment_keeps_heading_and_route(self):
        req = urllib.request.Request(self.url + "/api/doc/0/comments", method="POST", headers={
            "Content-Type": "application/json", "X-Review-Token": "t0k"}, data=json.dumps({
                "quote": "It holds.", "body": "Says who?", "where": "miva · Results", "hash": "#miva", "pos": 7,
                "page": 3, "rects": [[1, 2, 3, 4]]}).encode())
        with urllib.request.urlopen(req) as r:
            c = json.loads(r.read())
        self.assertEqual((c["where"], c["hash"], c["pos"], c["src"]), ("miva · Results", "#miva", 7, None))
        self.assertNotIn("page", c)
        md = review.export_md(review.Handler.docs[0], review.Handler.docs[0].load())
        self.assertIn("## miva · Results (open,", md)

    def test_browse_and_keep(self):
        req = urllib.request.Request(self.url + f"/api/browse?dir={self.site}", headers={"X-Review-Token": "t0k"})
        with urllib.request.urlopen(req) as r:
            j = json.loads(r.read())
        self.assertEqual([(e["name"], e["kind"]) for e in j["entries"]], [("assets", "dir"), ("index.html", "html")])
        self.assertTrue(review.keep_in_config(self.site / "index.html", self.tmp / "config.json"))
        self.assertFalse(review.keep_in_config(self.site / "index.html", self.tmp / "config.json"))
        e = json.loads((self.tmp / "config.json").read_text())["documents"][0]
        self.assertEqual(list(e), ["file"])
        self.assertEqual(review.config_docs({"documents": [e]})[0][0], Path(e["file"]))


def make_pdf(xref_stream):
    """A one-page PDF that already has a link annotation. With xref_stream, as pdfTeX writes them: the page objects
    in a compressed object stream, a cross-reference stream with a PNG predictor; else a classic xref table."""
    objs = {1: b"<</Type/Catalog/Pages 2 0 R>>",
            2: b"<</Type/Pages/Kids[3 0 R]/Count 1/MediaBox[0 0 612 792]>>",
            3: b"<</Type/Page/Parent 2 0 R/Contents 4 0 R/Annots[5 0 R]/Resources<<>>>>",
            5: b"<</Type/Annot/Subtype/Link/Rect[10 10 50 20]/A<</S/URI/URI(https://example.org/a\\)b)>>>>"}
    content = b"BT /F1 12 Tf 72 700 Td (Hello) Tj ET"
    out = bytearray(b"%PDF-1.5\n%\xe2\xe3\xcf\xd3\n")
    where = {}
    where[4] = len(out)
    out += b"4 0 obj\n<</Length %d>>\nstream\n" % len(content) + content + b"\nendstream\nendobj\n"
    if not xref_stream:
        for n in (1, 2, 3, 5):
            where[n] = len(out)
            out += b"%d 0 obj\n" % n + objs[n] + b"\nendobj\n"
        pos = len(out)
        out += b"xref\n0 6\n0000000000 65535 f \n" + b"".join(b"%010d 00000 n \n" % where[n] for n in range(1, 6))
        out += b"trailer\n<</Size 6/Root 1 0 R>>\nstartxref\n%d\n%%%%EOF\n" % pos
        return bytes(out)
    head = b" ".join(b"%d %d" % (n, 0) for n in (1, 2, 3, 5))
    body, offs = b"", []
    for n in (1, 2, 3, 5):
        offs.append(len(body))
        body += objs[n] + b"\n"
    head = b" ".join(b"%d %d" % (n, o) for n, o in zip((1, 2, 3, 5), offs)) + b"\n"
    packed = zlib.compress(head + body)
    where[6] = len(out)
    out += (b"6 0 obj\n<</Type/ObjStm/N 4/First %d/Filter/FlateDecode/Length %d>>\nstream\n" % (len(head), len(packed))
            + packed + b"\nendstream\nendobj\n")
    where[7] = len(out)
    rows = {0: (0, 0, 255), 1: (2, 6, 0), 2: (2, 6, 1), 3: (2, 6, 2), 4: (1, where[4], 0), 5: (2, 6, 3),
            6: (1, where[6], 0), 7: (1, where[7], 0)}
    raw, prev = b"", bytes(4)
    for n in range(8):   # W [1 2 1], each row PNG "Up"-filtered
        t, a, b = rows[n]
        row = bytes([t]) + a.to_bytes(2, "big") + bytes([b])
        raw += b"\x02" + bytes((x - y) & 255 for x, y in zip(row, prev))
        prev = row
    packed = zlib.compress(raw)
    out += (b"7 0 obj\n<</Type/XRef/Size 8/W[1 2 1]/Root 1 0 R/Filter/FlateDecode/DecodeParms<</Columns 4/Predictor 12>>"
            b"/Length %d>>\nstream\n" % len(packed) + packed + b"\nendstream\nendobj\nstartxref\n%d\n%%%%EOF\n" % where[7])
    return bytes(out)


class PdfExport(unittest.TestCase):
    """Export PDF for a PDF: highlight annotations appended as an incremental update."""
    C = [{"id": "c1", "author": "max", "created": "2026-12-07T14:56:51", "status": "open", "body": "Say “why”.",
          "replies": [{"author": "alexa", "created": "2026-12-07T16:00:00", "body": "Done ✓"}]},
         {"id": "c2", "author": "max", "created": "2026-12-07T15:00:00", "status": "resolved", "body": "Fine."}]
    ITEMS = [{"id": "c1", "page": 1, "rects": [[72, 698, 110, 712], [72, 684, 90, 698]]},
             {"id": "c2", "page": 1, "rects": [[200, 600, 260, 612]]},
             {"id": "c9", "page": 1, "rects": [[0, 0, 1, 1]]},          # no such comment
             {"id": "c1", "page": 7, "rects": [[0, 0, 1, 1]]}]          # no such page

    def check(self, xref_stream):
        src = make_pdf(xref_stream)
        self.assertEqual(review.Pdf(src).xref_stream, xref_stream)
        out, n = review.annotate_pdf(src, self.C, self.ITEMS)
        self.assertEqual(n, 2)
        self.assertTrue(out.startswith(src))
        pdf = review.Pdf(out)
        self.assertEqual(pdf.xref_stream, xref_stream)
        page = pdf.get(pdf.pages()[0])
        annots = [pdf.get(a) for a in page["Annots"]]
        self.assertEqual([a["Subtype"] for a in annots], ["Link", "Highlight", "Popup", "Highlight", "Popup"])
        self.assertEqual(bytes(annots[0]["A"]["URI"]), b"(https://example.org/a\\)b)")   # the old one, as it was
        hl = annots[1]
        text = bytes.fromhex(bytes(hl["Contents"])[1:-1].decode())[2:].decode("utf-16-be")
        self.assertEqual(text, "Say “why”.\n\nalexa (2026-12-07): Done ✓")
        self.assertEqual(hl["QuadPoints"][:8], [72, 712, 110, 712, 72, 698, 110, 698])
        self.assertEqual((hl["Rect"], hl["C"], pdf.get(hl["Popup"])["Parent"]), ([72, 684, 110, 712], [1, 0.8, 0], page["Annots"][1]))
        self.assertEqual(annots[3]["C"], [0.62, 0.65, 0.69])
        ap = pdf.indirect_at(pdf.xref[hl["AP"]["N"][0]][1])
        self.assertIn(b"re\n", ap[3])
        again, n2 = review.annotate_pdf(out, self.C, self.ITEMS[:1])   # a second update on top of the first
        p2 = review.Pdf(again)
        self.assertEqual((n2, len(p2.get(p2.pages()[0])["Annots"])), (1, 7))
        # a highlight without a comment: its lighter colour, no note, no popup
        marked, n3 = review.annotate_pdf(src, self.C, [{"id": "h1", "page": 1, "rects": [[72, 600, 120, 612]]}],
                                         [{"id": "h1", "author": "max", "quote": "q"}])
        p3 = review.Pdf(marked)
        a3 = [p3.get(a) for a in p3.get(p3.pages()[0])["Annots"]]
        self.assertEqual((n3, [a["Subtype"] for a in a3]), (0, ["Link", "Highlight"]))
        self.assertEqual((a3[1]["C"], "Contents" in a3[1], "Popup" in a3[1]), (review.HL_COLOR["mark"], False, False))

    def test_classic_xref(self):
        self.check(False)

    def test_xref_stream_and_object_streams(self):
        self.check(True)

    def test_not_a_pdf(self):
        with self.assertRaises(review.PdfError):
            review.annotate_pdf(b"%PDF-1.4\n%stub\n", self.C, self.ITEMS)

    def test_endpoint(self):
        tmp = Path(tempfile.mkdtemp(prefix="paper-review-export-"))
        (tmp / "p.pdf").write_bytes(make_pdf(True))
        (tmp / "p.comments.json").write_text(json.dumps({"schema": 1, "comments": self.C}))
        (tmp / "stub.pdf").write_bytes(b"%PDF-1.4\n%stub\n")
        review.Handler.docs = [review.Doc(0, tmp / "p.pdf"), review.Doc(1, tmp / "stub.pdf")]
        review.Handler.token = "t0k"
        srv = review.Server(("127.0.0.1", 0), review.Handler)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        url = f"http://127.0.0.1:{srv.server_address[1]}"
        try:
            def post(doc, body, token="t0k"):
                req = urllib.request.Request(f"{url}/api/doc/{doc}/export.pdf", method="POST", data=json.dumps(body).encode(),
                                             headers={"Content-Type": "application/json", "X-Review-Token": token})
                try:
                    with urllib.request.urlopen(req) as r:
                        return r.status, r.headers, r.read()
                except urllib.error.HTTPError as e:
                    return e.code, e.headers, e.read()
            self.assertEqual(post(0, {}, token="bad")[0], 403)
            code, h, body = post(0, {"filter": "open", "items": self.ITEMS})
            self.assertEqual((code, h["X-Comments"], h["Content-Type"]), (200, "1", "application/pdf"))
            self.assertIn('filename="p.reviewed.pdf"', h["Content-Disposition"])
            self.assertEqual(review.Pdf(body).get(review.Pdf(body).pages()[0])["Annots"].__len__(), 3)
            code, h, body = post(1, {"items": []})
            self.assertEqual(code, 400)
            self.assertIn("startxref", json.loads(body)["error"])
        finally:
            srv.shutdown()
            srv.server_close()


FAKE_CLAUDE = """#!{python}
# stands in for Claude Code: keeps its arguments and prompt, answers as its "mode" file says
import json, sys, time
from pathlib import Path
here = Path(__file__).parent
(here / "args.json").write_text(json.dumps(sys.argv[1:]))
(here / "prompt.txt").write_text(sys.stdin.read())
mode = (here / "mode").read_text().strip()
if mode == "slow":
    time.sleep(30)
if mode == "garbage":
    print("oops")
    sys.exit(2)
out = {{"notes": [{{"id": "a", "body": "Give the period in seconds (Table 2).", "why": "More specific."}},
                  {{"id": "b", "body": "Fine  as\\nit is.", "why": "Clear."}}], "summary": "Two notes, no overlap."}}
print(json.dumps({{"type": "result", "is_error": False, "structured_output": out, "total_cost_usd": 0.01}}))
"""


class AskClaude(unittest.TestCase):
    """Ask Claude, with a stand-in for the claude command: what it is asked and allowed, and where its answer goes."""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="paper-review-claude-"))
        (self.tmp / "p.pdf").write_bytes(b"%PDF-1.4\n")
        cs = [{"id": i, "author": "max", "status": "open", "page": 1, "quote": q, "prefix": "", "suffix": "",
               "rects": [], "body": b, "src": None, "replies": []}
              for i, q, b in (("a", "the pendulum swings", "period?"), ("b", "the mass", "Fine as it is."),
                              ("c", "the rod", "Context only."))]
        (self.tmp / "p.comments.json").write_text(json.dumps({"schema": 1, "comments": cs}))
        fake = self.tmp / "bin" / "claude"
        fake.parent.mkdir()
        fake.write_text(FAKE_CLAUDE.format(python=sys.executable))
        fake.chmod(0o755)
        (fake.parent / "mode").write_text("ok")
        self.bin = fake.parent
        review.Handler.docs = [review.Doc(0, self.tmp / "p.pdf")]
        review.Handler.token = "t0k"
        review.Handler.claude = str(fake)
        review.Handler.runs = {}
        self.srv = review.Server(("127.0.0.1", 0), review.Handler)
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{self.srv.server_address[1]}"

    def tearDown(self):
        for r in review.Handler.runs.values():
            r.stop()
        self.srv.shutdown()
        self.srv.server_close()
        review.Handler.claude, review.Handler.runs = None, {}

    def call(self, method, path, body=None):
        req = urllib.request.Request(self.url + path, method=method, data=json.dumps(body or {}).encode(),
                                     headers={"Content-Type": "application/json", "X-Review-Token": "t0k"})
        try:
            with urllib.request.urlopen(req) as r:
                return r.status, json.loads(r.read())
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read())

    def wait(self):
        for _ in range(200):
            st = json.loads(urllib.request.urlopen(self.url + "/api/doc/0/state").read())["claude"]
            if st["state"] != "running":
                return st
            threading.Event().wait(0.05)
        self.fail("Claude still running")

    def comments(self):
        return {c["id"]: c for c in json.loads((self.tmp / "p.comments.json").read_text())["comments"]}

    def test_suggestions_go_on_the_notes(self):
        code, r = self.call("POST", "/api/doc/0/claude", {"ids": ["a", "b", "nope"], "ask": "", "author": "max"})
        self.assertEqual((code, r["state"], r["ids"]), (202, "running", ["a", "b"]))
        st = self.wait()
        self.assertEqual((st["state"], st["changed"], st["same"], st["summary"]), ("done", 1, 1, "Two notes, no overlap."))
        cs = self.comments()
        s = cs["a"]["suggestion"]
        self.assertEqual((s["author"], s["body"], s["why"], s["base"]),
                         ("claude", "Give the period in seconds (Table 2).", "More specific.", "period?"))
        self.assertEqual(cs["a"]["body"], "period?")            # the note itself is the reviewer's to change
        self.assertNotIn("suggestion", cs["b"])                 # the same text, spaced differently: nothing to suggest
        self.assertNotIn("suggestion", cs["c"])
        args = json.loads((self.bin / "args.json").read_text())
        for flag in ("-p", "--restricted", "--strict-mcp-config", "--no-session-persistence"):
            self.assertIn(flag, args)
        self.assertEqual(args[args.index("--tools") + 1], "Read,Grep,Glob")
        self.assertEqual(args[args.index("--permission-mode") + 1], "dontAsk")
        self.assertEqual(args[args.index("--add-dir") + 1], str(self.tmp))
        prompt = (self.bin / "prompt.txt").read_text()
        for text in (str(self.tmp / "p.pdf"), "these ids: a, b.", "the pendulum swings", "Context only.",
                     review.REFINE_ASK, "helping max"):
            self.assertIn(text, prompt)
        # Dismiss (or Use it): the suggestion goes, and the note is not marked as changed for it
        code, c = self.call("PATCH", "/api/doc/0/comments/a", {"suggestion": None})
        self.assertEqual(code, 200)
        self.assertNotIn("suggestion", c)
        self.assertNotIn("updated", c)

    def test_one_run_at_a_time_and_stop(self):
        (self.bin / "mode").write_text("slow")
        self.assertEqual(self.call("POST", "/api/doc/0/claude", {"ids": ["a"]})[0], 202)
        code, r = self.call("POST", "/api/doc/0/claude", {"ids": ["b"]})
        self.assertEqual((code, r["error"]), (409, "Claude is already reading this document"))
        self.assertEqual(self.call("DELETE", "/api/doc/0/claude")[0], 200)
        self.assertEqual(self.wait()["state"], "stopped")
        self.assertNotIn("suggestion", self.comments()["a"])

    def test_errors(self):
        (self.bin / "mode").write_text("garbage")
        self.assertEqual(self.call("POST", "/api/doc/0/claude", {"ids": ["a"]})[0], 202)
        st = self.wait()
        self.assertEqual(st["state"], "error")
        self.assertIn("exit 2", st["error"])
        self.assertEqual(self.call("POST", "/api/doc/0/claude", {"ids": []})[0], 400)
        review.Handler.claude = str(self.tmp / "no-such-claude")
        code, r = self.call("POST", "/api/doc/0/claude", {"ids": ["a"]})
        self.assertEqual(code, 400)
        self.assertIn("not installed", r["error"])


class InstalledApp(unittest.TestCase):
    """install-app's bookkeeping: which app id open launches, and which of Chrome's launchers are ours to remove."""

    def test_app_id_and_launchers(self):
        tmp = Path(tempfile.mkdtemp(prefix="paper-review-app-"))
        url, a, b = "http://127.0.0.1:8765/", "a" * 32, "b" * 32
        with mock.patch.object(review, "STATE", tmp), mock.patch.object(review.Path, "home", return_value=tmp):
            self.assertIsNone(review.installed_app(url))
            (tmp / "app.json").write_text(json.dumps({"id": a, "url": url}))
            self.assertIsNone(review.installed_app(url))            # uninstalled in Chrome: its resources are gone
            (tmp / "browser/Default/Web Applications/Manifest Resources" / a).mkdir(parents=True)
            self.assertEqual(review.installed_app(url), a)
            self.assertIsNone(review.installed_app("http://127.0.0.1:9999/"))   # another port, another app
            apps = tmp / ".local/share/applications"
            apps.mkdir(parents=True)
            (apps / "chrome-x-Default.desktop").write_text(f"Exec=chrome --user-data-dir={tmp / 'browser'} --app-id={b}\n")
            (apps / "chrome-y-Default.desktop").write_text(f"Exec=chrome --user-data-dir=/elsewhere --app-id={a}\n")
            self.assertEqual(list(review.chrome_launchers(tmp / "browser").values()), [b])


class IdleExit(unittest.TestCase):
    def test_stops_when_no_page_asks(self):
        import socket
        import subprocess
        tmp = Path(tempfile.mkdtemp(prefix="paper-review-idle-"))
        (tmp / "a.pdf").write_bytes(b"%PDF-1.4\n")
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            port = s.getsockname()[1]
        r = subprocess.run([sys.executable, review.__file__, "serve", "--no-browser", "--port", str(port),
                            "--idle-exit", "1", str(tmp / "a.pdf")], capture_output=True, text=True, timeout=20,
                           env=dict(os.environ, XDG_STATE_HOME=str(tmp / "state")))
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("stopping", r.stdout)


class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a):
        pass


class ServerCheck(unittest.TestCase):
    def test_another_program_then_nothing(self):
        srv = http.server.HTTPServer(("127.0.0.1", 0), Quiet)
        port = srv.server_address[1]
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            self.assertIsNone(review.server_up(port))
        finally:
            srv.shutdown()
            srv.server_close()
        self.assertIs(review.server_up(port), False)


class Config(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="paper-review-cfg-"))
        for day in ("2026-12-05", "2026-12-06"):
            (self.tmp / "reports" / day).mkdir(parents=True)
            (self.tmp / "reports" / day / "report.pdf").write_bytes(b"%PDF-1.4\n")
        (self.tmp / "paper").mkdir()
        (self.tmp / "paper/main.pdf").write_bytes(b"%PDF-1.4\n")
        (self.tmp / "paper/main.tex").write_text(TEX_A)

    def test_documents(self):
        cfg = {"documents": [
            {"pdf": str(self.tmp / "reports/*/report.pdf")},
            {"pdf": str(self.tmp / "paper/main.pdf"), "name": "Draft", "build": "python3 build.py draft",
             "cwd": "..", "env": {"X": "~"}},
            {"pdf": str(self.tmp / "missing.pdf")}]}
        docs = review.config_docs(cfg)
        self.assertEqual(len(docs), 2)
        self.assertEqual(docs[0], (self.tmp / "reports/2026-12-06/report.pdf", None, None))
        pdf, build, name = docs[1]
        self.assertEqual(name, "Draft")
        self.assertEqual(build["cmd"], ["python3", "build.py", "draft"])
        self.assertEqual(Path(build["cwd"]).resolve(), self.tmp.resolve())
        self.assertEqual(build["env"], {"X": str(Path.home())})
        d = review.Doc(1, *docs[1])
        self.assertEqual((d.name, d.build), ("Draft", build))

    def test_build_guess_and_name(self):
        (self.tmp / ".git").mkdir()
        with mock.patch.object(review.shutil, "which", lambda n: f"/bin/{n}" if n == "tectonic" else None):
            d = review.Doc(0, self.tmp / "paper/main.pdf")
        self.assertEqual(d.build["cmd"], ["tectonic", "-X", "compile", "main.tex"])
        self.assertEqual(d.name, f"{self.tmp.resolve().name}/paper/main.pdf")
        with mock.patch.object(review.shutil, "which", lambda n: None):
            self.assertIsNone(review.Doc(0, self.tmp / "paper/main.pdf").build)

    def test_source_search_has_a_limit(self):
        self.assertEqual([p.name for p in review.tex_under(self.tmp / "paper")], ["main.tex"])
        for i in range(6):
            (self.tmp / f"f{i}.txt").write_text("x")
        self.assertIsNone(review.tex_under(self.tmp, limit=5))

    def test_keep_keeps_the_other_keys(self):
        cfg = self.tmp / "c.json"
        cfg.write_text(json.dumps({"author": "a", "documents": [{"pdf": str(self.tmp / "reports/*/report.pdf")}]}))
        self.assertTrue(review.keep_in_config(self.tmp / "paper/main.pdf", cfg))
        j = json.loads(cfg.read_text())
        self.assertEqual((j["author"], len(j["documents"])), ("a", 2))

    def test_token_kept_and_private(self):
        with mock.patch.object(review, "STATE", self.tmp / "state"):
            t = review.stable_token()
            self.assertEqual(review.stable_token(), t)
        self.assertEqual(os.stat(self.tmp / "state/token").st_mode & 0o777, 0o600)


if __name__ == "__main__":
    unittest.main(verbosity=1)
