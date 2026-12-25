// Black-box API test against a real server process with WORKER=0, so jobs
// queue but nothing launches Chrome or touches the sites.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PORT = 18790 + Math.floor(Math.random() * 100);
const BASE = `http://127.0.0.1:${PORT}`;
const TOKEN = 'test-token';
let srv, dataDir;

const req = async (method, p, body, { token = TOKEN } = {}) => {
  const res = await fetch(BASE + p, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, body: json };
};

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scraper-api-test-'));
  srv = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/server.js'], {
    env: { ...process.env, BIND_HOST: '127.0.0.1', PORT: String(PORT), API_TOKEN: TOKEN, DATA_DIR: dataDir, WORKER: '0' },
    stdio: 'ignore',
  });
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(BASE + '/health')).ok) return; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server did not start');
});

after(() => { srv?.kill('SIGTERM'); fs.rmSync(dataDir, { recursive: true, force: true }); });

test('auth: token required except health and docs', async () => {
  assert.equal((await req('GET', '/jobs', null, { token: '' })).status, 401);
  assert.equal((await req('GET', '/health', null, { token: '' })).status, 200);
  assert.equal((await req('GET', '/docs/json', null, { token: '' })).status, 200);
});

test('openapi spec lists the routes', async () => {
  const spec = (await req('GET', '/docs/json')).body;
  for (const p of ['/jobs', '/toc', '/jobs/{id}', '/jobs/{id}/result', '/jobs/{id}/retry', '/supported_sites', '/page', '/search']) assert.ok(spec.paths[p], p);
});

test('supported_sites: sorted domain list from the adapters', async () => {
  const r = await req('GET', '/supported_sites');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, ['52shuku.net', '68sto.com', '69shuba.com', '69shuba.tw', 'biquge.tw', 'deqixs.org', 'ixdzs.hk', 'ixdzs.tw', 'ixdzs8.com', 'jpxs123.com', 'novel543.com', 'novellunar.com', 'novels.com.tw', 'sto9.com', 'sudugu520.com', 'suduguu.com', 'twkan.com', 'uukanshu.cc', 'wfxs.tw']);
});

test('dedupe: identical active job is returned, different range is new', async () => {
  const body = { url: 'https://twkan.com/book/1.html', fromChapter: 5, maxChapters: 3 };
  const a = await req('POST', '/jobs', body);
  assert.equal(a.status, 202);
  const b = await req('POST', '/jobs', { ...body, delayMs: 9000 }); // pacing doesn't matter
  assert.equal(b.status, 200);
  assert.equal(b.body.id, a.body.id);
  assert.equal(b.body.deduped, true);
  const c = await req('POST', '/jobs', { ...body, fromChapter: 6 });
  assert.equal(c.status, 202);
  assert.notEqual(c.body.id, a.body.id);
  // Once cancelled, the same request makes a fresh job.
  await req('DELETE', `/jobs/${a.body.id}`);
  const d = await req('POST', '/jobs', body);
  assert.equal(d.status, 202);
  assert.notEqual(d.body.id, a.body.id);
});

test('retry: cancelled -> queued; queued/done refused', async () => {
  const j = (await req('POST', '/jobs', { url: 'https://www.wfxs.tw/xiaoshuo/7/' })).body;
  assert.equal((await req('POST', `/jobs/${j.id}/retry`)).status, 409); // still queued
  await req('DELETE', `/jobs/${j.id}`);
  const r = await req('POST', `/jobs/${j.id}/retry`);
  assert.equal(r.status, 202);
  assert.equal(r.body.status, 'queued');
  assert.equal(r.body.stopReason, undefined);
  assert.equal((await req('POST', '/jobs/nope/retry')).status, 404);
});

test('toc: kind, dedupe, validation, result before run', async () => {
  const a = await req('POST', '/toc', { url: 'https://novellunar.com/novel/some-slug' });
  assert.equal(a.status, 202);
  assert.equal(a.body.kind, 'toc');
  const b = await req('POST', '/toc', { url: 'https://novellunar.com/novel/some-slug' });
  assert.equal(b.body.id, a.body.id);
  // A toc job and a chapters job for the same URL are different work.
  const c = await req('POST', '/jobs', { url: 'https://novellunar.com/novel/some-slug' });
  assert.notEqual(c.body.id, a.body.id);
  assert.equal((await req('POST', '/toc', { url: 'https://example.com/' })).status, 400);
  assert.equal((await req('POST', '/toc', { url: 'https://twkan.com/book/1.html', extra: 1 })).status, 400);
  assert.equal((await req('GET', `/jobs/${a.body.id}/result`)).status, 409);
});

test('list filters by status', async () => {
  const queued = (await req('GET', '/jobs?status=queued')).body;
  assert.ok(queued.length > 0 && queued.every((j) => j.status === 'queued'));
  assert.equal((await req('GET', '/jobs?status=bogus')).status, 400);
});

test('engine: per-job choice is validated and part of dedupe', async () => {
  const body = { url: 'https://twkan.com/book/42.html', maxChapters: 1 };
  const a = await req('POST', '/jobs', { ...body, engine: 'patchright' });
  const b = await req('POST', '/jobs', { ...body, engine: 'extension' });
  assert.equal(a.status, 202);
  assert.equal(b.status, 202);
  assert.notEqual(a.body.id, b.body.id);
  assert.equal(a.body.params.engine, 'patchright');
  assert.equal((await req('POST', '/jobs', { ...body, engine: 'selenium' })).status, 400);
  assert.equal((await req('POST', '/toc', { url: body.url, engine: 'extension' })).status, 202);
});

test('priority: strings and arbitrary numbers map to numeric priorities and do not split dedupe', async () => {
  const body = { url: 'https://www.69shuba.com/book/90412.htm', fromChapter: 1 };
  const a = await req('POST', '/jobs', { ...body, priority: 'low' });
  assert.equal(a.status, 202);
  assert.equal(a.body.priority, 0);
  assert.equal(a.body.params.priority, undefined); // stored as job priority, not a scrape param
  const b = await req('POST', '/jobs', body);
  assert.equal(b.body.id, a.body.id);
  assert.equal(b.body.deduped, true);

  // String aliases, default, and arbitrary numbers (including negative and decimals).
  const cases = [
    [undefined, 100],
    ['normal', 100],
    ['high', 200],
    ['low', 0],
    [0, 0],
    [50, 50],
    [250, 250],
    [-10, -10],
    [12.5, 12.5],
  ];
  for (let i = 0; i < cases.length; i++) {
    const [input, want] = cases[i];
    const payload = { url: `https://www.69shuba.com/book/${91000 + i}.htm`, ...(input === undefined ? {} : { priority: input }) };
    const r = await req('POST', '/jobs', payload);
    assert.equal(r.status, 202, `priority=${JSON.stringify(input)}`);
    assert.equal(r.body.priority, want, `priority=${JSON.stringify(input)}`);
    assert.equal(r.body.params.priority, undefined);
    assert.equal((await req('GET', `/jobs/${r.body.id}`)).body.priority, want);
  }

  // Also supported on /page and /toc.
  const pg = await req('POST', '/page', { url: 'https://example.com/prio-page', priority: 75 });
  assert.equal(pg.status, 202);
  assert.equal(pg.body.priority, 75);
  assert.equal(pg.body.params.priority, undefined);
  const tc = await req('POST', '/toc', { url: 'https://www.69shuba.com/book/92000.htm', priority: 'high' });
  assert.equal(tc.status, 202);
  assert.equal(tc.body.priority, 200);
  assert.equal(tc.body.params.priority, undefined);

  // Invalid priorities are rejected (including values AJV would otherwise coerce).
  for (const bad of ['urgent', '', '50', null, true, false, {}]) {
    const r = await req('POST', '/jobs', { url: 'https://www.69shuba.com/book/93000.htm', priority: bad });
    assert.equal(r.status, 400, `expected 400 for priority=${JSON.stringify(bad)}`);
  }
});

test('notifyUrl: validated and kept with the job params', async () => {
  const bad = await req('POST', '/toc', { url: 'https://twkan.com/book/7.html', notifyUrl: 'ftp://x' });
  assert.equal(bad.status, 400);
  const ok = await req('POST', '/toc', { url: 'https://twkan.com/book/7.html', notifyUrl: 'https://ntfy.sh/t', notifyKind: 'json' });
  assert.equal(ok.status, 202);
  assert.equal(ok.body.params.notifyUrl, 'https://ntfy.sh/t');
  assert.equal(ok.body.params.notifyKind, 'json');
});

test('notifySecret: accepted but never echoed', async () => {
  const body = { url: 'https://twkan.com/book/8.html', notifyUrl: 'https://example.com/hook', notifySecret: 's3cret-value' };
  const a = await req('POST', '/jobs', body);
  assert.equal(a.status, 202);
  const seen = JSON.stringify([a.body, (await req('GET', `/jobs/${a.body.id}`)).body, (await req('GET', '/jobs')).body]);
  assert.ok(!seen.includes('s3cret-value'));
  assert.equal((await req('POST', '/jobs', { ...body, notifySecret: 'short' })).status, 400);
});

test('result paging slices chapters but keeps the total', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(dataDir, 'scraper.db'));
  const id = 'paging-test';
  db.prepare(`INSERT INTO jobs (id, kind, site, params, status, created_at, started_at, finished_at)
              VALUES (?, 'chapters', 'twkan', ?, 'done', 't', 't', 't')`)
    .run(id, JSON.stringify({ url: 'https://twkan.com/book/9.html' }));
  const ins = db.prepare(`INSERT INTO pages (job_id, seq, url, title, text) VALUES (?, ?, ?, ?, ?)`);
  for (let n = 1; n <= 5; n++) ins.run(id, n, `https://twkan.com/txt/9/${n}`, `第${n}章 标题`, `正文${n}`);
  db.close();
  const all = (await req('GET', `/jobs/${id}/result`)).body;
  assert.equal(all.chapterCount, 5);
  assert.equal(all.chapters.length, 5);
  assert.equal(all.offset, undefined);
  const slice = (await req('GET', `/jobs/${id}/result?offset=3&limit=10`)).body;
  assert.equal(slice.chapterCount, 5);
  assert.equal(slice.returned, 2);
  assert.deepEqual(slice.chapters.map((c) => c.number), [4, 5]);
  assert.equal(slice.chapters[0].index, 3);
});

test('page: any http(s) URL, defaults filled, engine pinned, dedupe on capture options', async () => {
  const a = await req('POST', '/page', { url: 'https://example.com/some/page' });
  assert.equal(a.status, 202);
  assert.equal(a.body.kind, 'page');
  assert.equal(a.body.site, 'generic');
  assert.deepEqual(a.body.params, { url: 'https://example.com/some/page', format: 'html', waitMs: 0, fullPage: true, engine: 'patchright' });
  assert.equal((await req('POST', '/page', { url: 'https://example.com/some/page#frag' })).body.id, a.body.id);
  const shot = await req('POST', '/page', { url: 'https://example.com/some/page', format: 'screenshot' });
  assert.equal(shot.status, 202);
  assert.notEqual(shot.body.id, a.body.id);
  const waited = await req('POST', '/page', { url: 'https://example.com/some/page', waitMs: 3000 });
  assert.notEqual(waited.body.id, a.body.id);
  // A known site's page keeps that site's name (and settings), even off a book URL.
  assert.equal((await req('POST', '/page', { url: 'https://twkan.com/' })).body.site, 'twkan');
  assert.equal((await req('GET', `/jobs/${a.body.id}/result`)).status, 409);
});

test('page: validation', async () => {
  for (const body of [
    { url: 'ftp://example.com/' },
    { url: 'file:///etc/passwd' },
    { url: 'https://example.com/', format: 'pdf' },
    { url: 'https://example.com/', engine: 'extension' },
    { url: 'https://example.com/', waitMs: 999_999 },
    { url: 'https://example.com/', fromChapter: 1 },
  ]) assert.equal((await req('POST', '/page', body)).status, 400, JSON.stringify(body));
});

test('page: result is the raw capture with its content type', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(dataDir, 'scraper.db'));
  const ins = db.prepare(`INSERT INTO jobs (id, kind, site, params, status, result, created_at, started_at, finished_at)
                          VALUES (?, 'page', 'generic', '{}', 'done', ?, 't', 't', 't')`);
  fs.mkdirSync(path.join(dataDir, 'captures'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'captures', 'page-html.html'), '<html><body>你好</body></html>');
  ins.run('page-html', JSON.stringify({ file: 'page-html.html', contentType: 'text/html; charset=utf-8', url: 'https://example.com/final?q=%E4%BD%A0' }));
  ins.run('page-gone', JSON.stringify({ file: 'page-gone.png', contentType: 'image/png', url: 'https://example.com/' }));
  db.close();
  const res = await fetch(`${BASE}/jobs/page-html/result`, { headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(res.headers.get('x-final-url'), 'https://example.com/final?q=%E4%BD%A0');
  assert.equal(await res.text(), '<html><body>你好</body></html>');
  const gone = await req('GET', '/jobs/page-gone/result');
  assert.equal(gone.status, 410);
  assert.match(gone.body.error, /expired/);
});

test('search: queues one job for all sites or the ones named, dedupes, validates', async () => {
  const all = await req('POST', '/search', { names: [' 我在精神病院學斬神 ', '我在精神病院學斬神'], author: ' 三九音域 ' });
  assert.equal(all.status, 202);
  assert.equal(all.body.kind, 'search');
  assert.equal(all.body.site, 'multi');
  assert.deepEqual(all.body.params.names, ['我在精神病院學斬神']);
  assert.equal(all.body.params.author, '三九音域');
  assert.ok(all.body.params.sites.includes('twkan') && all.body.params.sites.includes('novellunar'));
  const again = await req('POST', '/search', { names: ['我在精神病院學斬神'], author: '三九音域', priority: 'low' });
  assert.equal(again.status, 200);
  assert.equal(again.body.id, all.body.id);
  assert.equal((await req('GET', `/jobs/${all.body.id}/result`)).status, 409);

  const one = await req('POST', '/search', { names: ['默讀'], sites: ['ixdzs'] });
  assert.equal(one.status, 202);
  assert.equal(one.body.site, 'ixdzs');
  // Asked-for order doesn't make a different job.
  const two = await req('POST', '/search', { names: ['默讀'], sites: ['ixdzs', 'biquge'] });
  assert.deepEqual(two.body.params.sites, ['biquge', 'ixdzs']);
  assert.notEqual(two.body.id, one.body.id);
  assert.equal((await req('POST', '/search', { names: ['默讀'], sites: ['biquge', 'ixdzs'] })).body.id, two.body.id);

  const unknown = await req('POST', '/search', { names: ['默讀'], sites: ['ixdzs', 'nope'] });
  assert.equal(unknown.status, 400);
  assert.match(unknown.body.error, /nope/);
  assert.ok(unknown.body.supported.includes('ixdzs'));
  for (const bad of [{}, { names: [] }, { names: [' '] }, { names: ['x'], sites: [] }, { names: ['x'], url: 'https://twkan.com/' }]) {
    assert.equal((await req('POST', '/search', bad)).status, 400, JSON.stringify(bad));
  }
  const sites = (await req('GET', '/sites')).body;
  assert.equal(sites.twkan.search, true);
  assert.equal(sites.novellunar.search, false);
});

test('nu: search queues a nu job, dedupes, validates', async () => {
  const body = { names: ['我，死灵法师，遵纪守法', '我，死靈法師，遵紀守法'] };
  const a = await req('POST', '/nu/search', body);
  assert.equal(a.status, 202);
  assert.equal(a.body.kind, 'nu');
  assert.equal(a.body.site, 'novelupdates');
  assert.deepEqual(a.body.params, { op: 'search', ...body });
  const b = await req('POST', '/nu/search', body);
  assert.equal(b.status, 200);
  assert.equal(b.body.id, a.body.id);
  assert.equal((await req('POST', '/nu/search', { names: [body.names[0]] })).status, 202);
  assert.equal((await req('GET', `/jobs/${a.body.id}/result`)).status, 409);
  for (const bad of [{}, { names: [] }, { names: [''] }, { names: ['x'], op: 'login' }]) {
    assert.equal((await req('POST', '/nu/search', bad)).status, 400, JSON.stringify(bad));
  }
});

test('nu: group sync and login queue; the stored series list starts empty', async () => {
  const s = await req('POST', '/nu/group/sync', {});
  assert.equal(s.status, 202);
  assert.deepEqual(s.body.params, { op: 'syncGroup' });
  assert.equal((await req('POST', '/nu/group/sync', {})).body.id, s.body.id);
  assert.deepEqual((await req('POST', '/nu/login', {})).body.params, { op: 'login' });
  assert.deepEqual((await req('POST', '/nu/vocabulary', {})).body.params, { op: 'vocabulary' });
  assert.deepEqual((await req('GET', '/nu/group/series')).body, []);
  const spec = (await req('GET', '/docs/json')).body;
  for (const p of ['/nu/search', '/nu/group/sync', '/nu/login', '/nu/group/series']) assert.ok(spec.paths[p], p);
});

test('nu: releases and series validate, queue, and dedupe', async () => {
  const rel = { series: 'the-law-abiding-necromancer', release: 'c2', link: 'https://example.com/c2' };
  const a = await req('POST', '/nu/releases', rel);
  assert.equal(a.status, 202);
  assert.deepEqual(a.body.params, { op: 'addRelease', ...rel, dryRun: false, force: false });
  assert.equal((await req('POST', '/nu/releases', rel)).body.id, a.body.id);
  assert.equal((await req('POST', '/nu/releases', { ...rel, dryRun: true })).status, 202);
  for (const bad of [
    { release: 'c2', link: rel.link }, { ...rel, link: 'ftp://x' }, { ...rel, date: '2026-10-01' }, { ...rel, extra: 1 },
  ]) assert.equal((await req('POST', '/nu/releases', bad)).status, 400, JSON.stringify(bad));

  // A pending series: by id + title instead of slug, never both.
  const byId = { seriesId: '232967', seriesTitle: 'The Law-Abiding Necromancer', release: 'c3', link: rel.link };
  const c = await req('POST', '/nu/releases', byId);
  assert.equal(c.status, 202);
  assert.equal(c.body.params.seriesId, '232967');
  for (const bad of [
    { ...byId, series: rel.series }, { seriesId: '232967', release: 'c3', link: rel.link }, { ...byId, seriesId: 'abc' },
    { release: 'c3', link: rel.link },
  ]) assert.equal((await req('POST', '/nu/releases', bad)).status, 400, JSON.stringify(bad));
  const rs = await req('POST', '/nu/release-search', { title: 'The Law-Abiding Necromancer' });
  assert.equal(rs.status, 202);
  assert.deepEqual(rs.body.params, { op: 'releaseSearch', title: 'The Law-Abiding Necromancer' });
  assert.equal((await req('POST', '/nu/release-search', { title: 'x' })).status, 400);

  const ser = { title: 'A Test Series', associatedNames: ['測試'], genres: ['Fantasy'], dryRun: true };
  const s = await req('POST', '/nu/series', ser);
  assert.equal(s.status, 202);
  assert.equal(s.body.params.op, 'addSeries');
  for (const bad of [
    { ...ser, associatedNames: [] }, { ...ser, genres: [] }, { title: 'x', genres: ['Fantasy'] }, { ...ser, year: 'soon' },
  ]) assert.equal((await req('POST', '/nu/series', bad)).status, 400, JSON.stringify(bad));
});

test('nu: release batches validate, queue, and dedupe', async () => {
  const releases = [{ release: 'c4', link: 'https://example.com/c4' }, { release: 'c5', link: 'https://example.com/c5', date: '10/01/2026' }];
  const body = { series: 'the-law-abiding-necromancer', releases };
  const a = await req('POST', '/nu/releases/batch', body);
  assert.equal(a.status, 202);
  assert.deepEqual(a.body.params, { op: 'addReleases', ...body, dryRun: false, force: false });
  assert.equal((await req('POST', '/nu/releases/batch', body)).body.id, a.body.id);
  const byId = { seriesId: '232967', seriesTitle: 'The Law-Abiding Necromancer', releases };
  assert.equal((await req('POST', '/nu/releases/batch', byId)).status, 202);
  for (const bad of [
    { releases }, { ...body, releases: [] }, { ...body, seriesId: '232967', seriesTitle: 'x y' },
    { ...body, releases: [{ release: 'c4' }] }, { ...body, releases: [{ ...releases[0], extra: 1 }] },
    { ...body, releases: [...releases, { release: ' C4', link: 'https://example.com/again' }] },
    { ...body, releases: Array.from({ length: 51 }, (_, i) => ({ release: `c${i}`, link: 'https://example.com/' })) },
  ]) assert.equal((await req('POST', '/nu/releases/batch', bad)).status, 400, JSON.stringify(bad));
});

test('nu: submission log and screenshots', async () => {
  assert.deepEqual((await req('GET', '/nu/submissions')).body, []);
  assert.equal((await req('GET', '/nu/screenshots/nu-abc-series-filled.png')).status, 404);
  assert.equal((await req('GET', '/nu/screenshots/..%2Fscraper.db')).status, 400);
  fs.mkdirSync(path.join(dataDir, 'captures'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'captures', 'nu-abc-release-filled.png'), 'png');
  const res = await fetch(`${BASE}/nu/screenshots/nu-abc-release-filled.png`, { headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/png');
});

test('nu: series-info and associated-names validate and queue', async () => {
  const i = await req('POST', '/nu/series-info', { series: 'the-law-abiding-necromancer' });
  assert.equal(i.status, 202);
  assert.deepEqual(i.body.params, { op: 'seriesInfo', series: 'the-law-abiding-necromancer' });
  const body = { series: 'the-law-abiding-necromancer', add: ['我，死靈法師，遵紀守法'] };
  const a = await req('POST', '/nu/associated-names', body);
  assert.equal(a.status, 202);
  assert.deepEqual(a.body.params, { op: 'associatedNames', ...body, dryRun: false });
  assert.equal((await req('POST', '/nu/associated-names', body)).body.id, a.body.id);
  for (const bad of [
    { series: 'x' }, { add: ['a'] }, { series: 'x', add: [''] }, { series: 'x', names: ['a'] },
  ]) assert.equal((await req('POST', '/nu/associated-names', bad)).status, 400, JSON.stringify(bad));
});
