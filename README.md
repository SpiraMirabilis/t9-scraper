# chapter-scraper

An HTTP API that scrapes raw web-novel chapters on demand, using a real,
headed Chrome on a virtual display. It's built to feed the
[T9 translation pipeline](https://github.com/SpiraMirabilis/translate), but any
client can use it. A client queues a job, polls it, and fetches the result:
the same JSON shape the TamperMonkey scripts (`twkan.js`, `wfxs.js`,
`novellunar.js`) export. When a site throws a challenge it can't clear, you
solve it by hand in the scraper's browser over noVNC.

```
pipeline ──HTTP──▶ API :8787 ──▶ SQLite job queue ──▶ runner ──▶ engine ──▶ Chrome on Xvfb :99
                                                                                 ▲
                                    you ──browser──▶ noVNC gate :6080 ──▶ x11vnc ┘
```

Run it somewhere with a residential IP (a home server or desktop). Data-center
IPs get Cloudflare challenges on nearly every page.

## Docker

The quickest way to run it: see [QUICKSTART-Docker.md](QUICKSTART-Docker.md).
If you run T9 in Docker on the same machine, T9's `compose.yaml` includes the
scraper: `docker compose --profile scraper up -d` there.

```bash
mkdir -p t9-scraper/data && cd t9-scraper
curl -fsSLO https://raw.githubusercontent.com/SpiraMirabilis/t9-scraper/main/compose.yaml
docker compose up -d
```

## Setup without Docker

Linux with systemd, Node 22.13+, and Google Chrome (or Chromium, see
`deploy/scraper.env.example`). Clone to `~/scraper` (the systemd units assume
that path), then:

```sh
sudo apt install xvfb x11vnc novnc xdotool
npm install
cp deploy/scraper.env.example .env        # set API_TOKEN, VNC_PASSWORD, NOTIFY_URL
mkdir -p ~/.config/systemd/user && cp deploy/*.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now scraper-xvfb scraper-vnc scraper-novnc scraper
loginctl enable-linger "$USER"             # keep user services running after logout
```

Everything listens on loopback by default. noVNC: `http://localhost:6080/vnc.html`.
It asks for `VNC_PASSWORD` once, then remembers that browser for
`VNC_LOGIN_DAYS` (a signed cookie, not the password); `/logout` forgets it.
x11vnc itself listens only on a unix socket under `$XDG_RUNTIME_DIR`, with no
password of its own: `src/vnc-gate.js` is the only way in.
Add `LAUNCH_ON_START=1` to `.env` to open the browser at startup rather than
on the first job.

### Reaching it from another machine

If the pipeline runs elsewhere, or you want to solve challenges from your
phone, bind to a private network address. Never use a public one. With
[Tailscale](https://tailscale.com), for example, use the box's tailnet IP in
`.env`:

```env
BIND_HOST=100.x.y.z
NOVNC_BIND=100.x.y.z
VNC_URL="http://100.x.y.z:6080/vnc.html?autoconnect=1&resize=scale"
API_TOKEN=...                               # always set one off loopback
VNC_PASSWORD=...                            # likewise
```

The units order themselves after `tailscaled.service` when it exists, so the
address is up before they bind. A LAN address works the same way.

## API

Interactive docs: `http://localhost:8787/docs` (no token needed to read them).
All other routes except `/health` need `Authorization: Bearer $API_TOKEN`.

| Route | |
|---|---|
| `POST /toc` | `{url, priority?, engine?}`: read a book's chapter list without fetching chapters |
| `POST /search` | `{names, author?, sites?, priority?, engine?}`: find a book on the supported sites by title |
| `POST /page` | `{url, format?, waitMs?, fullPage?, priority?}`: fetch any page as rendered HTML or a PNG screenshot |
| `POST /jobs` | `{url, fromChapter?, fromUrl?, toChapter?, maxChapters?, delayMs?, priority?, engine?}`: scrape chapters |
| `GET /jobs/:id` | `status`: queued, running, blocked, done, failed or cancelled. Also `progress`, `stopReason`, `error`, and `vncUrl` while blocked |
| `GET /jobs/:id/result?offset=&limit=` | Chapters: export JSON, readable while the job runs and partial for failed or cancelled jobs; `offset`/`limit` return a slice of chapters. TOC: the chapter list. Search: the per-site hits. Page: the raw capture |
| `POST /jobs/:id/retry` | Requeue a failed or cancelled job; it resumes after its last captured page |
| `DELETE /jobs/:id` | Cancel |
| `GET /jobs?status=&limit=` | List, newest first |
| `GET /sites` | Effective per-site settings, and whether `POST /search` covers the site (`search`) |
| `GET /supported_sites` | JSON array of supported domains (subdomains included) |
| `GET /stats/challenges?since=` | Challenge outcomes per engine and site |
| `GET /health` | Engine and display status |

These `POST` routes return `202` with a new job. If an identical job (same
site, URL, range and engine) is already queued, running or blocked, they
return `200` with that job and `deduped: true` instead of starting a second copy.

How the chapter job fields work:
- **`url`** can be a book page or a chapter page. The site is picked from the URL.
- **`fromChapter`** is a TOC entry's `position`: the 1-based TOC position on twkan, wfxs, 69shuba, novel543, biquge, ixdzs, uukanshu, novels.com.tw, sto9, 69shubatw (69shuba.tw), suduguu, sudugu520, deqixs and 68sto, and the chapter number on 52shuku, jpxs123 and novellunar. If that position doesn't exist (sources have gaps), the job starts at the next one that does.
- **Defaults:** start at chapter 1, or at `url` if it's a chapter page, and run to the end of the book.
- **`toChapter`** is inclusive and compared against the chapter number parsed from the title.
- **`delayMs`** can only raise the site's pacing, never drop it below the floor.
- **`priority`** can be any number (higher runs first; default `100`) or the string aliases `"low"` (`0`), `"normal"` (`100`), or `"high"` (`200`). A running job steps aside between pages when a higher-priority job is queued, resuming later from its last captured page. Queued jobs at the same priority interleave round-robin across books (and long chapter jobs yield every `INTERLEAVE_CHAPTERS`, default `10`, when another same-priority book/job is waiting). Use `priority: "low"` (or `0`) for backfills so daily updates never wait behind them.
- **`engine`** picks the browser engine for this job; the default is `ENGINE`. The worker closes one engine's browser before starting the other.
- **69shubatw** is 69shuba.tw, a different site from 69shuba (69shuba.com). Its TOC comes 100 chapters to a page, about a second each, so the TOC of a book with thousands of chapters takes a minute or more; a `fromChapter` job reads only the TOC page it needs.
- **suduguu** (suduguu.com), **sudugu520** (sudugu520.com) and **deqixs** (deqixs.org) share a template but number their books separately. A chapter runs to 4-14 short pages, which are combined into one. The two sudugu sites have chapters with characters missing from the site's own text (得 or 齐 dropped throughout), so prefer another source where there is one. deqixs keeps those characters; its watermark lines are removed, and it allows one search every 5 seconds. Some books on these sites list a run of chapters twice, and jobs return them as listed.
- **68sto** is 68sto.com, a different site from sto9. It draws common characters with its own web font, and the scraper turns them back into text with a table for that font. If the site changes the font, jobs fail with a message saying so; `scripts/sto68-font.py` makes the new table.
- **52shuku** cuts whole books into pages that ignore chapter breaks, and the scraper finds the chapters by splitting the pages at their 第N章 / 番外 headings. Its TOC reads the latest chapter off the last page and lists chapters 1 to that number (each `url` is the book page plus `?chapter=N`; the page list is under `pages`). A `fromChapter` job searches the pages for that chapter, which costs a few page loads before it starts. The blurb before the first chapter is exported as `intro`.
- **jpxs123** offers each book as one txt download, so the scraper downloads that and splits it at its headings instead of reading pages. The file is cached under `data/booktext/` for `BOOK_TEXT_TTL_HOURS` (default 48), or until the book page shows a new upload. After the first download, a TOC or chapter job loads only the book page. The TOC lists chapters 1 to the latest number with their real titles (`url` = book page plus `?chapter=N`), and the blurb is exported as `intro`.

### Title search

`POST /search` looks a book up by title on every supported site, or only on
the ones named in `sites`, so you can find another source when one is missing
a chapter. It is one job that visits the sites in turn (about half a minute for
all of them, longer when a site throws a challenge):

- **`names`**: the untranslated title, in whatever form(s) you have. The
  scraper converts between Simplified and Traditional and asks each site in
  its own script; the result's `queries` shows what it typed.
- **`author`** is optional and never narrows the search. It adds
  `authorMatch` to hits on sites that show an author, and sorts those first.
- **`sites`**: site names as in `GET /sites` (e.g. `["biquge", "ixdzs"]`).

The result has `sites[]`, one entry per site with a `status`:

| `status` | |
|---|---|
| `ok` | Searched. `hits[]` (at most 20, exact titles first) may be empty |
| `blocked` | A challenge didn't clear by itself or with a click. Search jobs never wait for a human or send a notice |
| `failed` | Something else went wrong; see `error` |
| `unsupported` | The site has no search we can use (novellunar: English titles only; uukanshu: Cloudflare's firewall refuses its search form) |

A hit is `{title, author?, url, latest?, exact, authorMatch?}`. `exact` means
its title equals one of `names`, ignoring script, spaces and punctuation.
`matches[]` at the top level is every exact hit with its `site`. A hit's `url`
is a book page you can pass straight to `POST /toc` or `POST /jobs`. The job
itself fails only if no site could be searched.

An exact title isn't proof of the same book: sites carry same-titled books by
other authors (and some list the protagonist as the author), so compare the
TOC before switching sources. 52shuku's search is full-text and jpxs123's
shows no authors. jpxs123 also allows one search every 10 seconds.

### Page fetches

`POST /page` loads any http(s) URL, not just supported sites, in the same
browser. It waits out challenges the same way, paging you over noVNC if
needed. It captures once the page's load event fires (15 s cap), then waits
`waitMs` longer if set, for pages that render late:

- **`format`**: `html` (default; the live DOM, serialized after
  scripts ran) or `screenshot` (PNG).
- **`fullPage`**: screenshots only; `true` (default) captures the whole
  scrollable page, `false` just the 1600×1000 window.
- The result route returns the bytes as `text/html; charset=utf-8` or
  `image/png`, with `X-Final-Url` set to the URL after redirects. The job's
  `progress` also has `finalUrl`, `title` and `bytes`.
- Captures are files under `data/captures/`, deleted `CAPTURE_TTL_HOURS`
  (default 24, `0` = keep) after they're taken; after that the result route
  returns `410`. Fetch soon after the job finishes.
- Page jobs always run on Patchright: the extension only has permission for
  the supported sites.

A TOC result has `chapterCount`, `latest`, and `chapters[]` of
`{position, number, title, url}`. TOCs can include unnumbered extras (author's
notes, discussion posts) and can skip numbers; `number` is missing for extras.
Chapter exports list any skipped numbers in `numberGaps`.

### Python client

`client/scraper_client.py` uses only the standard library. Copy it into your pipeline (T9 ships a copy):

```python
sc = ScraperClient("http://127.0.0.1:8787", token=TOKEN)
toc = sc.toc(book_url)                                  # what's out there
export = sc.chapters(book_url, from_chapter=have + 1)   # blocks until done

job = sc.submit_chapters(book_url, priority="low")      # backfill
for ch in sc.iter_chapters(job["id"]):                  # read in slices, even mid-run
    ...
```

The module docstring has a fuller backfill loop. It also works as a CLI:
`SCRAPER_TOKEN=... python scraper_client.py chapters <url> --from 120 -o out.json`
(add `--backfill` for priority `0`, or `--priority N`).

## NovelUpdates

NovelUpdates (NU) has no API, so the scraper's browser posts our group's
releases for the pipeline. The pipeline owns the workflow: which series are
new, the wait after a first release, release order. These routes are the
browser steps. Each `POST` queues a `nu` job; poll it and read
`GET /jobs/:id/result` as with any job. Set `NOVELUPDATES_LOGIN`,
`NOVELUPDATES_PASSWORD` and `NOVELUPDATES_OUR_GROUP` (the group page URL).
The login lives in the Patchright profile; jobs log in again when it lapses.

| Route | |
|---|---|
| `POST /nu/search` | `{names}`: is the series on NU? `names` is the raw title in every form you have (Traditional *and* Simplified: NU's search doesn't convert). Result `{found, series, inOurGroup, candidates}`; `found` only when the series page's title or an associated name equals one of `names` |
| `POST /nu/group/sync` | Re-read our group page and store its series list. A series appears there once NU approves our first release of it |
| `GET /nu/group/series` | The stored list (no browser) |
| `POST /nu/release-search` | `{title}`: search the add-release form's Series box, which also finds series still awaiting approval (no public page yet). Result `{match: {id, title} \| null, ambiguous, hits}` |
| `POST /nu/releases` | `{series \| seriesId+seriesTitle, release, link, date?, dryRun?, force?}`: post a release (`release` is NU's label, e.g. `c12`, `v2c10`). Name a pending series by the id from `/nu/release-search` |
| `POST /nu/releases/batch` | `{series \| seriesId+seriesTitle, releases: [{release, link, date?}], dryRun?, force?}`: up to 50 releases of one series in one job, oldest first. Loads the series page and form once; stops at the first failure. Result `{status: done \| stopped, series, submitted, releases: [...]}` |
| `POST /nu/series-info` | `{series}`: a series page's id, title, associated names and newest releases |
| `POST /nu/associated-names` | `{series, add?, remove?, dryRun?}`: add or remove Associated Names, keeping everyone else's; the page is reloaded to check the save |
| `POST /nu/series` | `{title, associatedNames, genres, ...}`: submit a new series (search first). Unknown genre/tag/type/language names fail before anything is sent |
| `POST /nu/vocabulary` | The genre, tag, type and language names (with NU ids) that `POST /nu/series` accepts. Cache it |
| `POST /nu/login` | Log in now (setup; other jobs log in by themselves) |
| `GET /nu/submissions` | Everything submitted, newest first |
| `GET /nu/screenshots/:file` | Screenshots of the filled-in and submitted forms (kept `CAPTURE_TTL_HOURS`; new-series ones `NU_SERIES_SHOT_TTL_HOURS`, default 7 days) |

Never posting twice: `POST /nu/releases` returns `exists` if our group already
has that release on the series page, and `already_submitted` if the local log
says it was sent. NU moderates releases, so for hours the log is the only
record. If a job died between clicking submit and reading NU's reply, the
next attempt fails and asks you to check NU, then resend with `force: true`.
`dryRun: true` fills the form and takes a screenshot without submitting.

For the T9 side (the workflow, result codes, open issues), see
[docs/novelupdates-t9.md](docs/novelupdates-t9.md).

Search with `/series-finder/?sf=1&sh=` only. NU's `/?s=` search trips a
Cloudflare firewall rule.

## Per-site settings

Defaults live in each adapter's `defaults` (twkan: `delayMs: 4000, minDelayMs: 4000`,
because going faster triggers Turnstile). You can override them in `sites.json`
(see `sites.json.example`); it's re-read for every job. The keys are:
- pacing: `delayMs`, `minDelayMs`, `jitter`
- timeouts: `navTimeoutMs`, `challengeTimeoutMs`
- challenge handling: `challengeAutoWaitMs`, `challengeClicks`, `challengeClickWaitMs`

## Challenges

When a challenge shows up, the runner escalates in this order:
1. Wait for it to clear by itself.
2. Click the Turnstile checkbox, up to `challengeClicks` times.
3. Mark the job `blocked`, send a notice to `NOTIFY_URL` with the noVNC link, and wait up to `CHALLENGE_TIMEOUT_MS` for you to solve it.

A Cloudflare firewall block ("Sorry, you have been blocked") is different: a
rule matched the request itself, so there's nothing to click or solve. The job
fails at once (outcome `hardblock`) instead of paging you.

A job can also name its own `notifyUrl` (plus `notifyKind`: `ntfy` or `json`) in
`POST /jobs` or `POST /toc`. Its notice goes there as well as to `NOTIFY_URL`.

Each target can have a secret: `NOTIFY_SECRET` for the global one, and
`notifySecret` on the job (stored separately and never returned by the API).
Don't reuse `API_TOKEN` for either.
- `json`: the secret is an HMAC-SHA256 key and is never sent. Each notice has an
  `X-Scraper-Signature: t=<unix seconds>,v1=<hex>` header, where `v1` is
  `HMAC(secret, "<t>.<raw body>")`. Verify against the raw body, before parsing
  the JSON, and reject old timestamps. `verify_signature()` in the Python client does both:

  ```python
  from scraper_client import verify_signature
  if not verify_signature(SECRET, request.get_data(), request.headers.get("X-Scraper-Signature", "")):
      abort(401)
  ```
- `ntfy`: ntfy can't check signatures, so the secret is sent as an access token
  (`Authorization: Bearer tk_...`) for a protected topic.

Every outcome is logged to `challenge_events`.

## Engines (`ENGINE=`)

- **`patchright`** (default): Patchright, a Playwright fork with the CDP leaks
  patched, driving the real Chrome with a persistent profile.
- **`extension`**: plain Chrome with no debugging port. The `extension/` MV3
  extension talks to a loopback WebSocket, and keys and clicks go through
  `xdotool`. Google Chrome ignores `--load-extension`, so you install it once
  over noVNC: open `chrome://extensions`, turn on Developer mode, click "Load
  unpacked", and pick the repo's `extension/` directory (`/app/extension` in
  Docker). With `LAUNCH_ON_START=1` and `ENGINE=extension`, the browser opens
  on `chrome://extensions` until the extension is installed.

## Bake-off

Compares the engines on your real books:

1. `cp bakeoff/books.json.example bakeoff/books.json` and list your books (2-3 per site).
2. Install the timer: `cp deploy/scraper-bakeoff.* ~/.config/systemd/user/`, then
   `systemctl --user daemon-reload && systemctl --user enable --now scraper-bakeoff.timer`.
3. Each run (08:30 and 20:30, plus up to 30 min of random delay) reads every book's TOC and scrapes what's new
   with one engine. Morning and evening alternate engines, and the order swaps
   daily. Each engine keeps its own position per book (`bakeoff/state.json`),
   starting `initialBacklog` chapters back.
4. Once per engine, run a burst: `node scripts/bakeoff-run.js --engine patchright --burst 100`
   (100 consecutive chapters from the first book of each site).
5. Score it: `node scripts/bakeoff-report.js`. The deciding column is
   `human /100`: challenges that needed you, per 100 page loads.

Manual runs: `node scripts/bakeoff-run.js [--engine X] [--dry-run]`, with
`.env`'s `API_TOKEN` in the environment. Backfills and other pipeline jobs
don't count in the report (it only reads `bakeoff/runs.jsonl`), but they do
share the IP's reputation with Cloudflare.

## Cross-source check

Scrapes the same chapters of a book from every site that carries it and
compares them line by line, to catch lines an adapter (or the site) loses
and junk it lets through. `crosscheck/books.json` lists the books (two
together cover every adapter) and their sample chapters.

- Run: `node --env-file=.env scripts/crosscheck-run.js [--book NAME] [--chapters 1,200] [--sites twkan,uukanshu] [--dry-run]`.
  Chapter jobs go in at `priority: low`.
- Texts are converted to Simplified (opencc-js, a dev dependency) and reduced
  to letters and digits, then compared by character 4-grams, so script,
  quotes, conversion typos and paragraph breaks don't count as differences.
- `crosscheck/runs/<run>/report.md` lists, per chapter and site: **missing**
  lines (at least half of the other sites, and at least 2, have them),
  **extra** lines (no other site has them), our `[[site: …]]` markers, and
  sites whose text doesn't match the rest (**misaligned**: a wrong chapter
  or book, left out of the comparison). Each source's text is saved beside it.
- Exit code 1 means some site misses a line.
- Weekly timer (Sundays 04:00): `cp deploy/scraper-crosscheck.* ~/.config/systemd/user/`, then
  `systemctl --user daemon-reload && systemctl --user enable --now scraper-crosscheck.timer`.

The comparison itself (`src/crosscheck.js`) is pure and unit-tested offline;
the run script is the only part that touches the network.

## Adding a site

Copy an adapter in `src/sites/`. Its in-page half (`makeSite(common)`) must be
self-contained, because it gets serialized. For `POST /search`, export
`searchScript` (`'s'` or `'t'`) and `search(ctx, {query})`; most are one call
to `searchByUrl` or `searchByForm` in `common.js` with the result page's
selectors. Register it in
`src/sites/index.js`, then run `node scripts/build-inpage.js` to regenerate the
extension's files, and reload the extension.

## Tests

`npm test`. The API tests start a server with `WORKER=0` (jobs queue but
nothing runs), which is also useful for maintenance.
