<img src="desktop/paper-review.svg" alt="Paper Review logo: a comment on a highlighted passage of a page" width="112" align="right">

# Paper Review

A small local web page for reviewing a LaTeX paper the way Overleaf's review panel works: select text in the
rendered PDF, write a comment, and the comment is kept with the quoted text and the `.tex` file and line it came
from. Comments live in a JSON file beside the PDF, so they can be committed and answered by anyone, an agent
included. Python standard library only; nothing to install but a TeX engine for the Rebuild button.

It reviews **HTML pages** too (a report or a dashboard, with its images and videos beside it): see
[Review an HTML page](#review-an-html-page).

## Install the desktop app

```bash
./install.sh
```

This puts **Paper Review** in the applications menu and on the desktop, installs its icon, links the command
`paper-review` into `~/.local/bin`, and writes `~/.config/paper-review/config.json` from `config.example.json` when
there is none. Run it again after moving this folder.

Clicking the app starts the server in the background if it is not running and opens the page in a window of its
own: no address bar, bookmarks or tabs, with the app's name and icon in the dock (a Chromium-family browser in app
mode, with a profile of its own; without one, the page opens in a browser tab). Clicking again raises that window
instead of opening another (on X11). Once the window has been closed for five minutes, the server stops by itself.
Right-click the app in the dock or the applications menu for two more actions:

| action | what it does |
|---|---|
| **Pull the latest drafts and reopen** | `git pull --ff-only` in each repository that holds a listed document, then restarts the server (so a pattern picks up a newer file) and opens the page. A pull that cannot fast-forward changes nothing, and the notification says why |
| **Stop the server** | stops the server the app started |

The server's output goes to `~/.local/state/paper-review/server.log`. The same commands work from a terminal:
`paper-review open`, `paper-review update`, `paper-review stop`.

## Choose the documents

**Open…** in the toolbar (or `Ctrl+O`) browses your folders: click a folder to go in, **↑ Up** or `Backspace` to go back, or type a folder, or a PDF or HTML path, and press `Enter`. The list marks a PDF with a `.tex` beside it and a document with comments already; double-click one, or select it and **Open**. With **Keep it in the document list** ticked (the default) it is added to the config file below, so it is in the list next time; untick it to look at a PDF once. When the config lists nothing, the app starts with this dialog open.

The list itself lives in `~/.config/paper-review/config.json`; edit it to rename, reorder or remove documents, or to give one a build command:

```json
{
  "author": "alex",
  "port": 8765,
  "documents": [
    {"name": "Paper draft", "pdf": "~/projects/my-paper/main.pdf"},
    {"name": "Generated draft", "pdf": "~/projects/my-repo/paper/main.pdf",
     "build": ["python3", "tools/build_paper.py"], "cwd": "~/projects/my-repo"},
    {"pdf": "~/projects/my-repo/reports/*/report.pdf"},
    {"name": "Dashboard", "file": "~/projects/dashboard/index.html"}
  ]
}
```

| key | meaning |
|---|---|
| `author` | the name on your comments (default: your login) |
| `port` | default 8765 |
| `pdf` | the PDF; `~` and `$VARS` expand. With `*` in it, the last match in sorted order is taken, so a dated folder gives the newest |
| `file` | instead of `pdf`: a PDF or an HTML page, the same way |
| `name` | the label in the page's menu (default: the PDF's path inside its git repository) |
| `build` | the command the **Rebuild** button runs, a list or a string; without it, a `.tex` with the PDF's name beside it builds with tectonic, else latexmk, and with neither the button is hidden |
| `cwd`, `env` | where the build runs (relative to the PDF's folder; default that folder) and variables it gets |
| `window` | `"app"` (default): the app's own window; `"tab"`: a tab of your default browser |
| `browser` | the Chromium-family browser for the app window (default: the first of Chrome, Chromium, Edge, Brave found) |

To review other PDFs (or HTML pages) once, without the config: `paper-review path/to/a.pdf path/to/b.html` (in the foreground;
options `--port`, `--author`, `--no-browser`, `--config`).

The first start needs the internet once: it fetches PDF.js 4.10.38 from jsDelivr into `~/.cache/paper_review/` and
checks it against pinned SHA-256 hashes. After that it works offline. The server listens on 127.0.0.1 only and
answers only requests addressed to 127.0.0.1 or localhost.

## Use it

| to | do |
|---|---|
| open another document | **Open…** or `Ctrl+O` (see above) |
| comment | select text in the paper, click **Comment** (or press `C`), type, `Ctrl+Enter` |
| see a comment's text | click its card: the paper scrolls to the highlight |
| go through the comments | `N` and `P`: the next and the previous one in reading order |
| read without the panels | **Focus** or `F` (see below) |
| see the `.tex` lines | click the `file.tex:line` button on a card; **Open in VS Code** jumps to the line |
| answer, edit, close | **Reply**, **Edit**, **Resolve** (and **Reopen**), **Delete** on each card |
| filter | **Open**, **Resolved**, **All** above the list |
| take the comments elsewhere | **Export .md** downloads them as Markdown, by page |
| zoom | `−` / **Fit** / `+` in the toolbar, or the `-`, `0`, `+` keys |
| rebuild | **Rebuild** runs the document's build command and shows its last lines |

**Focus** hides the toolbar, the comment list and the source pane, and leaves the paper at a reading width on a dark
surround, with a column kept free on its right. Click a highlight, or press `N` / `P`, and that comment opens in
the column beside its passage, with Reply, Edit and Resolve; `C` still comments on a selection. A small bar at the
top right gives the page, the open comments and **Exit focus**; `Esc` closes a comment, then leaves focus, and so
does `F`. Opening a comment's `.tex` lines leaves focus so the source pane can show. The page remembers the mode.

The page checks the files every 2 s. When the PDF is rebuilt it loads the new one, keeps your place and puts every
comment back on its text: a card says **text changed** when only part of the quote is still found, and **text not
found in this PDF** when none of it is. When the comments file changes on disk (an agent's reply, a `git pull`),
the list updates by itself.

A rebuild rewrites the PDF in place. When the PDF is tracked in git and someone else pushes a newer one, `git pull`
refuses until the local copy is committed or restored (`git restore path/to/main.pdf`).

## Review an HTML page

Open an `.html` file like a PDF. The page shows as it is, in the viewer, with its own scripts, figures, videos,
tabs and routes working, and every comment works as on a PDF: select text, `C`, the list, `N` / `P`, Focus, replies
and the CLI, Export .md. Comments go to `<name>.comments.json` beside the page (`index.html` ->
`index.comments.json`). Where a PDF comment has a page, an HTML one keeps the heading it falls under and the page's
`#route` when it has one (a dashboard whose `#tabs` show one section at a time): clicking the card goes back to that
route, opens the `<details>` the text is folded in and scrolls to it. When the file changes on disk the page
reloads, keeps your place and puts the comments back on their text. `+` / `-` zoom the page; Fit is 100%.

The page runs sandboxed: its scripts run, but in an origin of their own, so they cannot read the app's page, its
write token or the comments API, nor open windows. The server serves only the page and the files in its folder
(none hidden, none above it), each with a `Content-Security-Policy: sandbox` header. A link to another site opens
in a browser tab; one to another local file is not followed. A page that keeps data in `localStorage` or fetches
its own files with `fetch()` cannot do so in the sandbox; images, videos, styles and web fonts load.

There is no Source pane or Rebuild for an HTML page. The highlights use the CSS Custom Highlight API (Chrome and
Edge 105+, Firefox 140+, Safari 17.2+); without it, comments still work, unhighlighted.

## Where comments go

Beside the PDF: `paper/main.pdf` → `paper/main.comments.json`. Commit the file to share the comments. To review a
PDF on a remote machine, forward the port and run the server there:

```bash
ssh -L 8765:127.0.0.1:8765 host   # then, on the host:
python3 paper_review.py --no-browser path/to/main.pdf
```

## For agents answering comments

```bash
paper-review list path/to/main.pdf          # open comments, with file:line
paper-review reply path/to/main.pdf ID "Changed in sections/08_results.tex." --resolve
```

Or edit the JSON. Each comment is

```json
{"id": "c20261206141938cb4f", "created": "2026-12-06T14:19:38", "author": "alex", "status": "open",
 "page": 3, "quote": "the pendulum then swings", "prefix": "…", "suffix": "…",
 "rects": [[220.6, 437.0, 289.5, 448.3]], "body": "Give the period in seconds.",
 "src": {"file": "sections/03_results.tex", "line": 10, "end_line": 10, "match": 1.0},
 "replies": [{"author": "claude", "created": "2026-12-06T14:19:40", "body": "Done."}]}
```

`rects` are boxes on the page in PDF points from the top-left corner; `status` is `open` or `resolved`; `src` is
`null` when fewer than half of the quote's words are found in the `.tex` files beside the PDF. Write the file
whole (the server replaces it atomically on each change).

A comment on an HTML page has no `page` or `rects`, and `src` is `null`; instead `where` names the page's `#route`
and the heading the quote falls under (`"miva · Four meanings of “internalising” the fast feedback"`), `hash` is the
route (`"#miva"`) and `pos` orders the comments down the page. The quote is the text to find in the HTML.

## How the source lookup works

The quote's words (case-folded; hyphens between letters dropped on both sides, so a PDF line break `milli- metres`
and the source's `first-order` both match) are aligned in order against the words of every `.tex` file under the
PDF's folder, with LaTeX command names and `%` comments removed. A few words of context on each side settle short
quotes. Text that LaTeX generates (macros such as `\SI{0.2}{\second}`, references, numbers in tables) does not
match, and the rest of the quote then carries the lookup.

Tests: `python3 test_paper_review.py`.
