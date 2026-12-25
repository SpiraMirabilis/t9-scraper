import { test } from 'node:test';
import assert from 'node:assert/strict';
import { adapterFor } from '../src/sites/index.js';
import { invokerSource } from '../src/inpage.js';
import * as site from '../src/sites/sto68.js';

const H = 'https://www.68sto.com';
const book = `${H}/stoinfo/RangXianMenZaiCiWeiDa.html`;
const read = (n) => `${H}/storead/RangXianMenZaiCiWeiDa/read_${n}.html`;
const FONTS = ['ya-5c37d452d5', 'song-6db9a22e42'];

test('68sto: URL recognition', () => {
  for (const url of [book, read(430), read(430).replace('www', 'm')]) {
    assert.equal(adapterFor(url), site, url);
    assert.equal(site.bookId(new URL(url)), 'RangXianMenZaiCiWeiDa');
  }
  assert.equal(adapterFor(`${H}/stoinfo/RangXianMenZaiCiWeiDa__.html`), site);
  for (const url of [`${H}/`, `${H}/tops.html`, `${H}/authors/HuShiEr.html`, 'https://evil-68sto.com/stoinfo/A.html']) {
    assert.equal(adapterFor(url), null, url);
  }
  assert.equal(adapterFor('https://sto9.com/book/12507.html').name, 'sto9');
});

test('68sto: private-use characters decode; an unknown font or character is an error', () => {
  assert.equal(site.decodeText('\ue176\ue1c6', FONTS), '不哪');
  assert.equal(site.decodeText('普通文字', []), '普通文字');
  assert.throws(() => site.decodeText('\ue100', ['ya-0000000000']), /changed its reader font.*ya-0000000000/);
  assert.throws(() => site.decodeText('\ue1c8', FONTS), /no character known for U\+E1C8/);
});

const captureCtx = (answers) => {
  const ctx = {
    slept: 0, retries: 0, meta: {}, setMeta: (p) => Object.assign(ctx.meta, p),
    sleep: async () => { ctx.slept++; }, url: async () => read(100),
    call: async (name, arg) => {
      assert.equal(name, 'capture');
      if (arg?.retry) ctx.retries++;
      return answers.length > 1 ? answers.shift() : answers[0];
    },
  };
  return ctx;
};
const ready = { status: null, locked: false, bookName: '書', title: '第1章 一', lines: ['甲\ue176', '乙'], fonts: FONTS };

test('68sto: capture waits for late text and never stores the loading panel', async () => {
  const ctx = captureCtx([{ status: 'loading' }, { status: 'loading' }, ready]);
  assert.deepEqual(await site.capture(ctx), { title: '第1章 一', text: '甲不\n乙' });
  assert.equal(ctx.slept, 2);
  assert.equal(ctx.meta.bookName, '書');

  const stuck = captureCtx([{ status: 'stopped', message: '請稍後' }]);
  await assert.rejects(site.capture(stuck), /did not load at .*read_100\.html: 請稍後/);
  assert.ok(stuck.retries >= 5);
  await assert.rejects(site.capture(captureCtx([{ ...ready, locked: true }])), /paywall/);
  assert.equal(await site.capture(captureCtx([{ ...ready, lines: [] }])), null);
});

// The engines pass null when a method gets no argument.
test('68sto: in-page capture reports the loading and retry panels', async () => {
  const invoke = new Function(`return (${invokerSource(site)});`)();
  let clicks = 0, loading = true;
  const panel = {
    classList: { contains: () => loading },
    querySelector: (sel) => (sel === '.pt-body-retry' ? (loading ? null : { click: () => clicks++ }) : { textContent: ' 請稍候。 ' }),
  };
  globalThis.document = { querySelector: () => ({ querySelector: () => panel }) };
  try {
    assert.deepEqual(await invoke({ name: 'capture', arg: null }), { status: 'loading', message: '請稍候。' });
    await invoke({ name: 'capture', arg: { retry: true } });
    assert.equal(clicks, 0);
    loading = false;
    assert.equal((await invoke({ name: 'capture', arg: null })).status, 'stopped');
    assert.equal(clicks, 0);
    await invoke({ name: 'capture', arg: { retry: true } });
    assert.equal(clicks, 1);
  } finally { delete globalThis.document; }
});

test('68sto: start and end', async () => {
  const ctx = {
    meta: {}, setMeta: (p) => Object.assign(ctx.meta, p), goto: async (u) => { ctx.at = u; },
    call: async () => ({ bookName: '書', author: '人', entries: [1, 2, 3].map((n) => ({ title: `第${n}章`, url: read(n) })) }),
  };
  assert.equal(await site.resolveStart(ctx, { url: read(3).replace('www', 'm'), fromChapter: 2 }), read(2));
  assert.equal(ctx.at, book);
  assert.equal(await site.resolveStart({}, { url: read(3).replace('www', 'm') }), read(3));
  await assert.rejects(site.resolveStart(ctx, { url: book, fromChapter: 4 }), /chapter 4 not found/);
  const end = `${H}/storead/RangXianMenZaiCiWeiDa/readend.html`;
  assert.equal(await site.next({ call: async () => end }), 'end');
  assert.equal(site.isEndUrl(end), true);
  assert.equal(site.isEndUrl(read(1)), false);
});
