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
