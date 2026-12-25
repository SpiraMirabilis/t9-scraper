import { test } from 'node:test';
import assert from 'node:assert/strict';
import { adapterFor } from '../src/sites/index.js';
import { groupChapters } from '../src/sites/common.js';
import { invokerSource } from '../src/inpage.js';
import * as site from '../src/sites/shuba69tw.js';

const origin = 'https://69shuba.tw';
const book = `${origin}/book/402283/`;
const read = (n) => `${origin}/read/402283/${n}`;

test('69shubatw: URL recognition, separate from 69shuba.com', () => {
  for (const url of [book, `${origin}/indexlist/402283/`, `${origin}/indexlist/402283/2/`, read(413463), read('413463_2')]) {
    assert.equal(adapterFor(url), site, url);
    assert.equal(site.bookId(new URL(url)), '402283');
  }
  assert.equal(adapterFor('https://www.69shuba.com/book/402283.htm').name, '69shuba');
  assert.equal(adapterFor('https://evil-69shuba.tw/book/402283/'), null);
  assert.equal(adapterFor(`${origin}/fenlei/wuxia/1/`), null);
  assert.equal(adapterFor(`${origin}/`), null);
});

// A book of `total` chapters; chapter at position p is /read/402283/<1000+p>.
const fakeCtx = (total, { tocPage } = {}) => {
  const visited = [], asked = [];
  const ctx = {
    visited, asked, meta: {},
    setMeta: (p) => Object.assign(ctx.meta, p),
    sleep: async () => {},
    goto: async (u) => { visited.push(u); },
    call: async (name, arg) => {
      if (name === 'bookMeta') return { bookName: '書名', author: '作者' };
      assert.equal(name, 'tocPage');
      asked.push(arg.url);
      if (tocPage) return tocPage(arg, asked.length);
      const pages = Math.ceil(total / 100);
      const page = Math.min(Number(arg.url.match(/\/402283\/(\d+)\/$/)?.[1] || 1), pages); // past the end = last page
      const start = (page - 1) * 100 + 1;
      const entries = [];
      for (let p = start; p <= Math.min(total, start + 99); p++) entries.push({ title: `第${p}章`, url: read(1000 + p) });
      return { page, start, total, entries };
    },
  };
  return ctx;
};

test('69shubatw: readToc walks every TOC page', async () => {
  const ctx = fakeCtx(177);
  const toc = await site.readToc(ctx, { url: read(413463) });
  assert.deepEqual(ctx.visited, [book]);
  assert.deepEqual(ctx.asked, [`${origin}/indexlist/402283/`, `${origin}/indexlist/402283/2/`]);
  assert.equal(toc.bookName, '書名');
  assert.equal(toc.author, '作者');
  assert.deepEqual(toc.chapters.map((c) => c.position), Array.from({ length: 177 }, (_, i) => i + 1));
  assert.equal(toc.chapters[176].url, read(1177));
  assert.equal((await site.readToc(fakeCtx(200), { url: book })).chapters.length, 200);
});

test('69shubatw: resolveStart reads only the TOC page it needs', async () => {
  const at = async (n, total = 177) => {
    const ctx = fakeCtx(total);
    const url = await site.resolveStart(ctx, { url: book, fromChapter: n });
    assert.equal(ctx.asked.length, 1);
    assert.deepEqual(ctx.meta, { bookName: '書名', author: '作者' });
    return url;
  };
  assert.equal(await at(undefined), read(1001));
  assert.equal(await at(100), read(1100));
  assert.equal(await at(101), read(1101));
  await assert.rejects(at(178), /chapter 178 not found on the TOC \(it has 177\)/);
  await assert.rejects(at(301), /chapter 301 not found/);
  assert.equal(await site.resolveStart({}, { url: read('5_2') }), read('5_2'));
  assert.equal(await site.resolveStart({}, { url: book, fromUrl: read(7) }), read(7));
});

test('69shubatw: a TOC page without usable URLs fails loudly; a refused one is reloaded once', async () => {
  const good = { page: 1, start: 1, total: 1, entries: [{ title: '第1章', url: read(1) }] };
  for (const url of [null, `${origin}/read/999/1`, 'https://ads.example.com/read/402283/1']) {
    const ctx = fakeCtx(1, { tocPage: () => ({ ...good, entries: [{ title: '第1章', url }] }) });
    await assert.rejects(site.readToc(ctx, { url: book }), /no chapter URL for 1 of 1 entries/);
  }
  const once = fakeCtx(1, { tocPage: (_, i) => (i === 1 ? { error: 'HTTP 403' } : good) });
  assert.equal((await site.readToc(once, { url: book })).chapters.length, 1);
  assert.deepEqual(once.visited, [book, `${origin}/indexlist/402283/`]);
  await assert.rejects(site.readToc(fakeCtx(1, { tocPage: () => ({ error: 'HTTP 403' }) }), { url: book }), /TOC page 1: HTTP 403/);
});

test('69shubatw: next() presses ArrowRight, ends on 書末頁, and never ends early on a dead key', async () => {
  const run = async (label, urls) => {
    let i = 0, presses = 0;
    const ctx = {
      url: async () => urls[i],
      call: async (name) => { assert.equal(name, 'nextLabel'); return label; },
      pressKey: async (key) => { assert.equal(key, 'ArrowRight'); presses++; if (i < urls.length - 1) i++; },
      navigateBy: async (action) => { const before = urls[i]; await action(); return urls[i] !== before; },
    };
    return { result: await site.next(ctx), presses };
  };
  assert.deepEqual(await run('下一章', [read(1), read(2)]), { result: 'navigated', presses: 1 });
  assert.deepEqual(await run('下一頁', [read(1), read('1_2')]), { result: 'navigated', presses: 1 });
  assert.deepEqual(await run('書末頁', [read(1), book]), { result: 'end', presses: 0 });
  assert.deepEqual(await run('下一章', [read(1), book]), { result: 'end', presses: 1 });
  await assert.rejects(run('下一章', [read(1)]), /did nothing/);
});

test('69shubatw: "(1 / 2)" pages of a chapter merge', () => {
  const chapters = groupChapters([
    { url: read(1), title: '第1章 百歲雜役(1 / 2)', text: '上' },
    { url: read('1_2'), title: '第1章 百歲雜役(2 / 2)', text: '下' },
    { url: read(2), title: '第2章 延壽之法(1 / 1)', text: '續' },
  ]);
  assert.deepEqual(chapters.map((c) => [c.number, c.title, c.sourceUrls.length]), [[1, '第1章 百歲雜役', 2], [2, '第2章 延壽之法', 1]]);
});

test('69shubatw: tocPage gets each URL from the click handler the page\'s script registers', async (t) => {
  const el = (textContent, extra = {}) => ({ textContent, getAttribute: () => null, hasAttribute: () => false, ...extra });
  const list = { id: '_ab1' };
  const items = ['第1章 一', '第2章 二'].map((s) => el(s, { closest: () => list }));
  // Same shape as the site's: ignores untrusted clicks, window.open on ctrl-click.
  const code = `(function(){var l=document.getElementById("_ab1"),ids=atob("MTEsMjI=").split(',');
    l.addEventListener('keydown',function(){throw new Error('not a click');});
    l.addEventListener('click',function(e){if(e.isTrusted===false)return;e.preventDefault();
      var u='/read/402283/'+ids[document.items.indexOf(e.target)];
      if(e.ctrlKey){window.open(u,'_blank','noopener');}else{window.location.href=u;}});})();`;
  const doc = {
    items, getElementById: (id) => (id === list.id ? list : null),
    querySelectorAll: (sel) => (sel.startsWith('ul.last9') ? items
      : sel.startsWith('script') ? [el('var other = 1;'), el(code)]
        : [el('1 - 100章'), el('101 - 102章', { hasAttribute: (a) => a === 'selected' })]),
  };
  globalThis.DOMParser = class { parseFromString() { return doc; } };
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, text: async () => '' }));
  t.after(() => { delete globalThis.DOMParser; });
  const invoke = new Function(`return (${invokerSource(site)});`)();
  const arg = { url: `${origin}/indexlist/402283/2/` };
  assert.deepEqual(await invoke({ name: 'tocPage', arg }), {
    page: 2, start: 101, total: 102,
    entries: [{ title: '第1章 一', url: read(11) }, { title: '第2章 二', url: read(22) }],
  });
  globalThis.fetch.mock.mockImplementation(async () => ({ ok: false, status: 403 }));
  assert.deepEqual(await invoke({ name: 'tocPage', arg }), { error: 'HTTP 403' });
});
