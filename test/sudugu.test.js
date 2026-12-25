import { test } from 'node:test';
import assert from 'node:assert/strict';
import { adapterFor, adapterByName } from '../src/sites/index.js';
import { groupChapters } from '../src/sites/common.js';
import { cleanHits } from '../src/search.js';
import { suduguu, sudugu520, deqixs, stripWatermarks } from '../src/sites/sudugu.js';

const D = 'https://www.deqixs.org';
const S = 'https://www.sudugu520.com';

test('sudugu family: URL recognition', () => {
  for (const [url, site, id] of [
    ['https://www.suduguu.com/6328/4566202.html', suduguu, '6328'],
    ['https://suduguu.com/6328/', suduguu, '6328'],
    [`${S}/425/464260-2.html`, sudugu520, '425'],
    [`${S}/5/p-2.html`, sudugu520, '5'],
    [`${D}/96/1807114_2.html`, deqixs, '96'],
    [`${D}/2/2`, deqixs, '2'],
  ]) {
    assert.equal(adapterFor(url), site, url);
    assert.equal(site.bookId(new URL(url)), id);
  }
  assert.equal(adapterByName('sudugu520'), sudugu520);
  for (const url of [`${S}/xuanhuan/`, `${S}/`, `${D}/sort/1/1.html`, 'https://evil-deqixs.org/96/']) {
    assert.equal(adapterFor(url), null, url);
  }
});

const tocCtx = (pages) => {
  const ctx = {
    visited: [], meta: {}, setMeta: (p) => Object.assign(ctx.meta, p), sleep: async () => {},
    goto: async (u) => { ctx.visited.push(u); },
    call: async (name) => {
      assert.equal(name, 'tocPage');
      return { bookName: '书', author: '人', ...pages[ctx.visited.at(-1)] };
    },
  };
  return ctx;
};
const e = (host, id, n) => ({ title: `第${n}章`, url: `${host}/${id}/${n}.html` });

test('sudugu family: TOC pages are followed, and only as far as needed', async () => {
  const pages = {
    [`${S}/5/`]: { entries: [e(S, 5, 1), e(S, 5, 2)], next: `${S}/5/p-2.html#dir` },
    [`${S}/5/p-2.html`]: { entries: [e(S, 5, 3)], next: null },
  };
  let ctx = tocCtx(pages);
  const toc = await sudugu520.readToc(ctx, { url: `${S}/5/2.html` });
  assert.deepEqual(toc.chapters.map((c) => c.position), [1, 2, 3]);
  assert.equal(toc.author, '人');
  assert.deepEqual(ctx.visited, [`${S}/5/`, `${S}/5/p-2.html`]);

  ctx = tocCtx(pages);
  assert.equal(await sudugu520.resolveStart(ctx, { url: `${S}/5/`, fromChapter: 2 }), `${S}/5/2.html`);
  assert.equal(ctx.visited.length, 1);
  assert.deepEqual(ctx.meta, { bookName: '书', author: '人' });
  await assert.rejects(sudugu520.resolveStart(tocCtx(pages), { url: `${S}/5/`, fromChapter: 9 }), /chapter 9 not found.*has 3/);
  assert.equal(await sudugu520.resolveStart({}, { url: `${S}/5/2-3.html` }), `${S}/5/2-3.html`);

  // deqixs: "#" on the last page resolves to the page itself.
  ctx = tocCtx({
    [`${D}/2/`]: { entries: [e(D, 2, 1)], next: `${D}/2/2` },
    [`${D}/2/2`]: { entries: [e(D, 2, 2)], next: `${D}/2/2#` },
  });
  assert.equal((await deqixs.readToc(ctx, { url: `${D}/2/` })).chapters.length, 2);
});

test('sudugu family: a TOC page that repeats the first one, or is empty, is an error', async () => {
  await assert.rejects(sudugu520.readToc(tocCtx({
    [`${S}/5/`]: { entries: [e(S, 5, 1)], next: `${S}/5/p-2.html` },
    [`${S}/5/p-2.html`]: { entries: [e(S, 5, 1)], next: null },
  }), { url: `${S}/5/` }), /repeats the first/);
  await assert.rejects(sudugu520.readToc(tocCtx({ [`${S}/5/`]: { entries: [], next: null } }), { url: `${S}/5/` }), /no chapters/);
});

test('sudugu family: pages of a chapter merge; the book page and lastchapter.php end the job', async () => {
  const recs = [
    { url: `${D}/96/1.html`, title: '第一章 叛徒！（1 / 2）', text: '上' },
    { url: `${D}/96/1_2.html`, title: '第一章 叛徒！（2 / 2）', text: '下' },
    { url: `${D}/96/2.html`, title: '第二章 无间道（1 / 1）', text: '续' },
  ];
  assert.deepEqual(groupChapters(recs).map((c) => [c.number, c.sourceUrls.length]), [[1, 2], [2, 1]]);

  const next = (site, url, href) => {
    const gone = [];
    return site.next({ url: async () => url, call: async () => href, goto: async (u) => gone.push(u) })
      .then((r) => [r, gone[0]]);
  };
  assert.deepEqual(await next(deqixs, `${D}/96/1.html`, `${D}/96/1_2.html`), ['navigated', `${D}/96/1_2.html`]);
  assert.deepEqual(await next(deqixs, `${D}/96/9_2.html`, `${D}/modules/article/lastchapter.php?aid=96`), ['end', undefined]);
  assert.deepEqual(await next(sudugu520, `${S}/425/9-4.html`, `${S}/425/`), ['end', undefined]);
  assert.deepEqual(await next(sudugu520, `${S}/425/9-4.html`, null), ['end', undefined]);
});

test('deqixs: watermark lines are dropped, prose is kept', () => {
  assert.deepEqual(stripWatermarks([
    '请.访问.得.奇.小.说网看最新章节！地址：d\\\\E\\\\q\\\\i\\\\x\\\\s\\\\.\\\\o\\\\R\\\\g',
    '请记住：ＷＷＷ.ＤЕＱⅰХＳ.ОＲＧ德奇小.说网、首发只有这一个站，其它点网站随时断更哦！',
    '必应搜索“嘚齐小说网”可看本书最新更新章节！',
    '「德」「旗」「小」「说」「网」「手打」「更新」',
    '（请记住101??????.??????网站，观看最快的章节更新）',
    '（请记住 超好用，??????????????????.??????等你读 网站，观看最快的章节更新）',
    '101??????.??????全手打无错站',
    '更新不易，记得分享网',
  ]), []);
  const prose = ['王平越想越觉得奇怪。', '「说」「不说」「说」', '“什么？？？？？？”', '更新不易，大家体谅。', '你说得奇怪，小说网站也没有。'];
  assert.deepEqual(stripWatermarks(prose), prose);
  assert.deepEqual(stripWatermarks(['他走了。（请记住101??????.??????网站，观看最快的章节更新）']), ['他走了。']);
});

test('sudugu family: end-of-chapter markers are dropped', async () => {
  const ctx = { meta: { bookName: '书' }, call: async () => ({ title: '第1章', lines: ['（本章开始）', '正文', '(本章完)', '（还有耶）'] }) };
  assert.equal((await sudugu520.capture(ctx)).text, '（本章开始）\n正文');
});

test('deqixs search: result list, else the book page it redirected to', async () => {
  const row = { title: '夜无疆', url: `${D}/2/#dir`, author: '作者：辰东', latest: '第832章' };
  let answers = [[], [row]];
  let errors = [null];
  let slept = 0;
  const ctx = {
    goto: async () => {}, navigateBy: async (f) => { await f(); return true; }, sleep: async () => { slept++; },
    call: async (name) => {
      if (name === 'common.submitSearch') return true;
      return name === 'siteError' ? errors.shift() : answers.shift();
    },
  };
  assert.deepEqual(cleanHits(await deqixs.search(ctx, { query: '夜无疆' }), deqixs),
    [{ title: '夜无疆', author: '辰东', url: `${D}/2/`, latest: '第832章' }]);

  // Too soon after the last search: wait and ask again.
  const wait = '对不起，两次搜索的间隔时间不得少于 5 秒';
  answers = [[], [row]]; errors = [wait];
  assert.equal((await deqixs.search(ctx, { query: '夜无疆' })).length, 1);
  assert.equal(slept, 1);
  answers = [[], [], []]; errors = [wait, wait, wait];
  await assert.rejects(deqixs.search(ctx, { query: '夜无疆' }), /间隔时间/);
  answers = [[]]; errors = ['对不起，搜索关键字请不要少于 4 个字节'];
  await assert.rejects(deqixs.search(ctx, { query: '诡' }), /不要少于/);
});
