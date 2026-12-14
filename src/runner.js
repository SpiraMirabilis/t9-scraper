// The generic crawl loop -- the userscripts' run loop, driven from outside the
// page. Per page: settle (wait out any challenge) -> delay -> capture -> stop
// checks -> store -> advance. Site specifics live in the adapters.
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { jobs, pages, challenges } from './db.js';
import { activate } from './engines/index.js';
import { notify } from './notify.js';
import { chapterKey, parseChapterNumber, groupChapters, numberGaps, CN_HEADER_RE } from './sites/common.js';
import { adapterByName } from './sites/index.js';
import { siteSettings, effectiveDelay } from './settings.js';
import { ops as nuOps, SERIES_SHOT_RE } from './nu.js';
import { queryForms, rankHits, cleanHits } from './search.js';

export class Cancelled extends Error {}
// A low-priority job stepping aside for a more urgent one; it goes back in the
// queue with its pages kept and resumes after the last one.
export class Yielded extends Error {}
// A challenge that didn't clear by itself, in a job that doesn't page a human
// (search): the site is skipped.
export class Blocked extends Error {}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// The page navigated out from under an evaluate (e.g. a challenge cleared).
const isNavError = (err) =>
  /Execution context was destroyed|navigation|Target closed|frame was detached|Frame with ID|No tab with id|Cannot access contents|extension disconnected/i
    .test(err?.message || '');

// A search job visits several sites: it passes each site's adapter, shares one
// progress object between the contexts, and sets humanSolve: false.
function makeContext(job, page, control, engine, { adapter = adapterByName(job.site), humanSolve = true, progress } = {}) {
  const settings = siteSettings(adapter);
  const ctx = {
    job, page, adapter, settings,
    meta: { ...job.meta },

    setMeta(patch) {
      Object.assign(ctx.meta, patch);
      jobs.setMeta(job.id, ctx.meta);
    },

    checkCancelled() { if (control.cancelled) throw new Cancelled(); },
    // For an adapter's search to report a challenge of the site's own.
    blocked: (message) => new Blocked(message),

    async sleep(ms) {
      const end = Date.now() + ms;
      while (Date.now() < end) { ctx.checkCancelled(); await sleep(Math.min(250, end - Date.now())); }
    },

    url: () => page.url(),
    pressKey: (key) => page.pressKey(key),

    // Run a named in-page method (see src/inpage.js). Retries when the page
    // navigates out from under it (e.g. a challenge clearing itself).
    async call(name, arg) {
      for (let attempt = 0; ; attempt++) {
        try {
          return await page.call(adapter, name, arg);
        } catch (err) {
          if (attempt < 3 && isNavError(err)) {
            await page.waitForLoad();
            await sleep(500);
            continue;
          }
          throw err;
        }
      }
    },

    async isChallenged() {
      try { return await ctx.call('common.isChallenged'); }
      catch (err) { if (isNavError(err)) return true; throw err; } // mid-redirect: keep waiting
    },

    async waitClear(ms) {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        await ctx.sleep(1000);
        if (!(await ctx.isChallenged())) return true;
      }
      return false;
    },

    // Challenge escalation: let it clear on its own -> click the Turnstile
    // checkbox -> mark blocked and page a human. Every outcome is logged to
    // challenge_events (the bake-off's scoreboard).
    async waitOutChallenge() {
      if (!(await ctx.isChallenged())) return;
      const since = Date.now();
      const url = await page.url();
      const log = (outcome) => {
        challenges.add({ jobId: job.id, engine: engine.name, site: adapter.name, url, outcome,
          seconds: Math.round((Date.now() - since) / 1000) });
        // Per-job tally, so a job's status shows what it ran into.
        const tally = { ...(ctx._progress.challenges || {}) };
        tally[outcome] = (tally[outcome] || 0) + 1;
        ctx.progress({ challenges: tally });
        console.log(`[job ${job.id}] challenge at ${url}: ${outcome} after ${Math.round((Date.now() - since) / 1000)}s`);
      };

      // A firewall block won't clear and can't be solved: fail now rather
      // than paging a human for CHALLENGE_TIMEOUT_MS.
      if (await ctx.call('common.isHardBlocked').catch(() => false)) {
        log('hardblock');
        throw new Error(`Cloudflare blocked ${url} (a firewall rule, not a challenge)`);
      }

      if (await ctx.waitClear(settings.challengeAutoWaitMs)) { log('auto'); return; }

      for (let i = 0; i < settings.challengeClicks; i++) {
        const clicked = await page.clickChallenge().catch((err) => {
          console.warn(`[job ${job.id}] challenge click failed: ${err.message}`);
          return false;
        });
        if (!clicked) break; // no widget to click (e.g. a block page)
        if (await ctx.waitClear(settings.challengeClickWaitMs)) { log('click'); await page.waitForLoad(); return; }
      }

      if (!humanSolve) {
        log('skipped');
        throw new Blocked(`challenge at ${url} did not clear by itself`);
      }

      jobs.setStatus(job.id, 'blocked');
      ctx.progress({ blockedAt: new Date().toISOString(), blockedUrl: url });
      await page.bringToFront();
      await notify({
        job,
        title: `Scraper blocked (${job.site})`,
        message: `Job ${job.id} hit a challenge at ${url} that didn't clear by itself. Solve it at ${config.vncUrl}`,
      });
      const humanSince = Date.now();
      while (await ctx.isChallenged()) {
        if (Date.now() - humanSince > settings.challengeTimeoutMs) {
          log('timeout');
          throw new Error(`challenge not solved within ${Math.round(settings.challengeTimeoutMs / 1000)}s`);
        }
        await ctx.sleep(1500);
      }
      log('human');
      await page.waitForLoad();
      jobs.setStatus(job.id, 'running');
      ctx.progress({ blockedAt: undefined, blockedUrl: undefined });
    },

    async settle() {
      await page.waitForLoad();
      await ctx.waitOutChallenge();
    },

    // Navigate with retries; transient network errors shouldn't kill a long run.
    async goto(url) {
      for (let attempt = 1; ; attempt++) {
        ctx.checkCancelled();
        try {
          await page.goto(url, { timeout: settings.navTimeoutMs });
          break;
        } catch (err) {
          if (attempt >= 3) throw err;
          console.warn(`[job ${job.id}] goto ${url} failed (${err.message.split('\n')[0]}), retry ${attempt}`);
          await ctx.sleep(5000 * attempt);
        }
      }
      await ctx.settle();
    },

    // Run an action that should navigate (e.g. a keypress). False if the URL
    // didn't change in time.
    async navigateBy(action) {
      const before = await page.url();
      const moved = page.waitForUrlChange(before, 15_000);
      await action();
      if (!(await moved)) return false;
      await ctx.settle();
      return true;
    },

    _progress: progress || { ...job.progress },
    progress(patch) {
      Object.assign(ctx._progress, patch);
      for (const k of Object.keys(ctx._progress)) if (ctx._progress[k] === undefined) delete ctx._progress[k];
      jobs.setProgress(job.id, ctx._progress);
    },
  };
  return ctx;
}

// TOC job: read the book's chapter list, store it as the job result.
async function runTocJob(job, control) {
  const engine = await activate(job.params.engine);
  const page = await engine.open();
  await page.bringToFront();
  const ctx = makeContext(job, page, control, engine);
  page.setNavTimeout(ctx.settings.navTimeoutMs);
  ctx.progress({ engine: engine.name });
  const toc = await ctx.adapter.readToc(ctx, job.params);
  const chapters = toc.chapters.map((c) => ({
    ...c,
    number: Number.isFinite(c.number) ? c.number : (parseChapterNumber(c.title) ?? undefined),
  }));
  const u = new URL(job.params.url);
  jobs.setResult(job.id, {
    book: ctx.adapter.bookId(u),
    site: job.site,
    checkedAt: new Date().toISOString(),
    ...toc,
    chapterCount: chapters.length,
    latest: chapters[chapters.length - 1] || null,
    chapters,
  });
  ctx.progress({ chapters: chapters.length });
  return 'toc';
}

// Page captures are files, not DB rows: a full-page PNG runs to megabytes, and
// every job listing parses each row's result.
const CAPTURE_DIR = path.join(config.dataDir, 'captures');
export const capturePath = (file) => path.join(CAPTURE_DIR, file);

// Delete captures older than CAPTURE_TTL_HOURS (NovelUpdates new-series
// screenshots: NU_SERIES_SHOT_TTL_HOURS). Goes by file age, so files whose
// job row is gone are swept too. A TTL of 0 keeps those files. Returns how
// many were removed.
export function pruneCaptures(now = Date.now()) {
  const ttlHours = (f) => (SERIES_SHOT_RE.test(f) ? config.nu.seriesShotTtlHours : config.captureTtlHours);
  let n = 0;
  let names = [];
  try { names = fs.readdirSync(CAPTURE_DIR); } catch { return 0; }
  for (const f of names) {
    const ttl = ttlHours(f);
    if (!ttl) continue;
    try {
      if (fs.statSync(capturePath(f)).mtimeMs < now - ttl * 3600_000) { fs.unlinkSync(capturePath(f)); n++; }
    } catch { /* raced with a capture or another sweep */ }
  }
  return n;
}

// Page job: load any URL (waiting out challenges like any job), optionally
// wait longer for scripts to render, then save the HTML or a screenshot.
async function runPageJob(job, control) {
  const engine = await activate(job.params.engine);
  const page = await engine.open();
  await page.bringToFront();
  const ctx = makeContext(job, page, control, engine);
  page.setNavTimeout(ctx.settings.navTimeoutMs);
  ctx.progress({ engine: engine.name });
  const p = job.params;

  await ctx.goto(p.url);
  await page.waitForFullLoad(15_000); // images and late scripts; a stuck one doesn't block
  if (p.waitMs) {
    await ctx.sleep(p.waitMs);
    await ctx.waitOutChallenge(); // a delayed interstitial
  }
  ctx.checkCancelled();

  const shot = p.format === 'screenshot';
  const body = shot ? await page.screenshot({ fullPage: p.fullPage }) : Buffer.from(await page.content());
  const file = `${job.id}.${shot ? 'png' : 'html'}`;
  fs.mkdirSync(CAPTURE_DIR, { recursive: true });
  fs.writeFileSync(capturePath(file), body);
  const info = {
    url: await page.url(),
    title: await page.title().catch(() => ''),
    contentType: shot ? 'image/png' : 'text/html; charset=utf-8',
    bytes: body.length,
  };
  jobs.setResult(job.id, { ...info, file, capturedAt: new Date().toISOString() });
  ctx.progress({ finalUrl: info.url, title: info.title, bytes: info.bytes });
  return 'page';
}

// NovelUpdates job: one operation from src/nu.js, whose return value is the
// job result. Always Patchright: it holds the NU login.
async function runNuJob(job, control) {
  const engine = await activate('patchright');
  const page = await engine.open();
  await page.bringToFront();
  const ctx = makeContext(job, page, control, engine);
  page.setNavTimeout(ctx.settings.navTimeoutMs);
  ctx.progress({ engine: engine.name });
  const op = nuOps[job.params.op];
  if (!op) throw new Error(`unknown nu op ${job.params.op}`);
  jobs.setResult(job.id, await op(ctx, job.params));
  return job.params.op;
}

// Search job: look a title up on each chosen site, one after the other. A
// site that fails or stays challenged is reported and skipped; the job fails
// only when no site could be searched at all.
async function runSearchJob(job, control) {
  const engine = await activate(job.params.engine);
  const page = await engine.open();
  await page.bringToFront();
  const { names, author, sites } = job.params;
  const queries = queryForms(names);
  const progress = { ...job.progress, engine: engine.name, sitesTotal: sites.length, sitesDone: 0 };
  const out = [];
  for (const site of sites) {
    const adapter = adapterByName(site);
    if (!adapter?.search) { out.push({ site, status: 'unsupported' }); progress.sitesDone++; continue; }
    const ctx = makeContext(job, page, control, engine, { adapter, humanSolve: false, progress });
    page.setNavTimeout(ctx.settings.navTimeoutMs);
    ctx.checkCancelled();
    ctx.progress({ site });
    const query = adapter.searchScript === 's' ? queries.simplified : queries.traditional;
    const entry = { site, query };
    try {
      const raw = await adapter.search(ctx, { query, names, author });
      const hits = rankHits(cleanHits(raw, adapter), names, author);
      Object.assign(entry, {
        status: 'ok', searchUrl: await page.url(), exactCount: hits.filter((h) => h.exact).length, hits,
      });
    } catch (err) {
      if (err instanceof Cancelled) throw err;
      Object.assign(entry, {
        status: err instanceof Blocked ? 'blocked' : 'failed', error: err.message.split('\n')[0],
      });
      console.warn(`[job ${job.id}] search ${site}: ${entry.error}`);
    }
    out.push(entry);
    ctx.progress({ sitesDone: progress.sitesDone + 1 });
  }
  jobs.setResult(job.id, {
    names, ...(author ? { author } : {}), queries,
    searchedAt: new Date().toISOString(),
    matches: out.flatMap((s) => (s.hits || []).filter((h) => h.exact).map(({ exact, ...h }) => ({ site: s.site, ...h }))),
    sites: out,
  });
  const bad = out.filter((s) => s.status === 'blocked' || s.status === 'failed');
  if (bad.length && !out.some((s) => s.status === 'ok')) {
    throw new Error(`no site could be searched (${bad.map((s) => `${s.site}: ${s.status}`).join(', ')})`);
  }
  return 'search';
}

// Returns the stop reason: end | toChapter | maxChapters | stall | toc | page
// | search | the nu op.
export async function runJob(job, control) {
  if (job.kind === 'toc') return runTocJob(job, control);
  if (job.kind === 'search') return runSearchJob(job, control);
  if (job.kind === 'page') return runPageJob(job, control);
  if (job.kind === 'nu') return runNuJob(job, control);
  const engine = await activate(job.params.engine);
  const page = await engine.open();
  await page.bringToFront();
  const ctx = makeContext(job, page, control, engine);
  const { adapter, settings } = ctx;
  page.setNavTimeout(settings.navTimeoutMs);
  const p = job.params;
  const delayMs = effectiveDelay(settings, p.delayMs);
  // Only ever adds time, so minDelayMs is a true floor.
  const pace = () => Math.round(delayMs * (1 + Math.random() * settings.jitter));
  ctx.progress({ delayMs, engine: engine.name });

  // Rebuild loop state from what's already stored (a resumed job).
  const stored = pages.all(job.id);
  let lastKey = null, chapters = 0, lastUrl = null;
  for (const pg of stored) {
    const k = chapterKey(pg);
    if (k !== lastKey || !k) chapters++;
    lastKey = k; lastUrl = pg.url;
  }
  const startChapters = chapters;

  // Stores one record; returns a stop reason, or null to go on.
  const store = async (r, pageUrl) => {
    r.url = r.url || pageUrl;
    const number = Number.isFinite(r.number) ? r.number : parseChapterNumber(r.title);
    const key = chapterKey(r);
    const isNewChapter = !key || key !== lastKey;

    if (p.toChapter && Number.isFinite(number) && number > p.toChapter) return 'toChapter';
    if (isNewChapter && p.maxChapters && chapters >= p.maxChapters) return 'maxChapters';

    pages.add(job.id, r);
    if (isNewChapter) chapters++;
    lastKey = key;
    const st = pages.stats(job.id);
    ctx.progress({ ...st, chapters, lastUrl: r.url, lastTitle: r.title, lastChapter: number ?? undefined });

    if (await adapter.isEndAfterCapture(ctx, r)) return 'end';
    // One page per chapter: we already know the range is complete.
    if (adapter.onePagePerChapter) {
      if (p.maxChapters && chapters >= p.maxChapters) return 'maxChapters';
      if (p.toChapter && Number.isFinite(number) && number >= p.toChapter) return 'toChapter';
    }
    return null;
  };

  // A site whose whole book comes in one download (jpxs123's txt): the
  // adapter returns every record from the start chapter on, in order. A
  // resumed job skips the ones it already stored.
  if (adapter.bookRecords) {
    const recs = await adapter.bookRecords(ctx, p);
    if (!recs.length) throw new Error(`no chapter text in ${p.url}`);
    for (const r of recs.slice(stored.length)) {
      ctx.checkCancelled();
      const stop = await store(r, p.url);
      if (stop) return stop;
    }
    return 'end';
  }

  if (lastUrl) {
    console.log(`[job ${job.id}] resuming after ${stored.length} stored pages at ${lastUrl}`);
    await ctx.goto(lastUrl);
    if ((await adapter.next(ctx)) === 'end') return 'end';
  } else {
    const start = await adapter.resolveStart(ctx, p);
    console.log(`[job ${job.id}] starting at ${start}`);
    await ctx.goto(start);
  }

  for (;;) {
    ctx.checkCancelled();
    const url = await page.url();
    if (adapter.isEndUrl(url)) return 'end';
    if (lastUrl && url === lastUrl) return 'stall'; // navigation didn't move

    // Let post-load transforms (e.g. trad->simp conversion) finish first.
    await ctx.sleep(pace());
    await ctx.waitOutChallenge();

    let rec = await adapter.capture(ctx);
    if (!rec && await ctx.isChallenged()) {
      await ctx.waitOutChallenge();
      rec = await adapter.capture(ctx);
    }
    if (!rec) {
      // No body: walked off the end of the book -- unless nothing was ever
      // captured, which means the job started on something that isn't a
      // chapter page.
      if (!lastUrl) throw new Error(`no chapter text at ${url} (not a chapter page?)`);
      return 'end';
    }

    // A page that holds parts of several chapters (52shuku) comes back as an
    // array of records, stored in order under the page's URL.
    const pageUrl = await page.url();
    for (const r of Array.isArray(rec) ? rec : [rec]) {
      r.url = pageUrl;
      const stop = await store(r, pageUrl);
      if (stop) return stop;
    }
    lastUrl = pageUrl;

    // Step aside, between pages, if something more urgent is queued or this
    // job has finished its interleave slice and a same-priority peer is waiting.
    const yieldReason = control.shouldYield?.(chapters - startChapters);
    if (yieldReason) throw new Yielded(typeof yieldReason === 'string' ? yieldReason : '');

    if ((await adapter.next(ctx)) === 'end') return 'end';
  }
}

// The export, in the same shape the userscripts saved (plus job info).
export function buildResult(job) {
  if (job.kind === 'toc' || job.kind === 'nu' || job.kind === 'search') return { ...(job.result || {}), job: { id: job.id, status: job.status } };
  const adapter = adapterByName(job.site);
  const stored = pages.all(job.id);
  let chapters = groupChapters(stored, { headerRe: adapter.headerRe || CN_HEADER_RE });
  // Paged books (52shuku): a chapter has no page of its own and neighbours
  // share pages, so clients get its TOC url as sourceUrls[0] (they treat that
  // as the chapter's identity and cursor) and the pages under pageUrls.
  if (adapter.chapterUrl) {
    chapters = chapters.map((c) => ({ ...c, sourceUrls: [adapter.chapterUrl(job.params.url, c.number)], pageUrls: c.sourceUrls }));
  }
  return {
    book: adapter.bookId(new URL(job.params.url)),
    site: job.site,
    capturedAt: job.finishedAt || new Date().toISOString(),
    chapterCount: chapters.length,
    pageCount: new Set(stored.map((pg) => pg.url)).size, // 52shuku stores several rows per page
    source: (stored[0] && stored[0].url) || job.params.url,
    ...adapter.exportMeta(job.meta, job.params),
    numberGaps: numberGaps(chapters),
    job: { id: job.id, status: job.status, stopReason: job.stopReason, params: job.params },
    chapters,
  };
}
