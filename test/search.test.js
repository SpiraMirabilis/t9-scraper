import { test } from 'node:test';
import assert from 'node:assert/strict';
import { queryForms, rankHits, cleanHits, titleKey } from '../src/search.js';
import { adapterByName } from '../src/sites/index.js';
import { invokerSource } from '../src/inpage.js';

test('queryForms: each script from whichever form was given', () => {
  const want = { simplified: '我在精神病院学斩神', traditional: '我在精神病院學斬神' };
  assert.deepEqual(queryForms(['我在精神病院學斬神']), want);
  assert.deepEqual(queryForms(['我在精神病院学斩神']), want);
  // The caller's own Traditional form wins over converting the Simplified one.
  assert.deepEqual(queryForms(['头发', '頭髮']), { simplified: '头发', traditional: '頭髮' });
  assert.deepEqual(queryForms([' 默读 ']), { simplified: '默读', traditional: '默讀' });
});

test('titleKey: script, spaces, punctuation and case are ignored', () => {
  assert.equal(titleKey('我，死靈法師，遵紀守法'), titleKey('我,死灵法师 遵纪守法'));
  assert.notEqual(titleKey('默讀'), titleKey('默讀2'));
});

test('rankHits: exact titles first, right author before wrong, then site order', () => {
  const hits = [
    { title: '我在精神病院學斬神哈迪斯', author: '三九音域', url: 'u1' },
    { title: '我在精神病院學斬神', author: '祿巡', url: 'u2' },
    { title: '我在精神病院学斩神', url: 'u3' },
    { title: '我在精神病院學斬神', author: '三九音域', url: 'u4' },
  ];
  const r = rankHits(hits, ['我在精神病院学斩神'], '三九音域');
  assert.deepEqual(r.map((h) => h.url), ['u4', 'u3', 'u2', 'u1']);
  assert.deepEqual(r.map((h) => h.exact), [true, true, true, false]);
  assert.deepEqual(r.map((h) => h.authorMatch), [true, undefined, false, true]);
  // No author asked for: no authorMatch, site order within exact.
  const plain = rankHits(hits, ['我在精神病院學斬神']);
  assert.deepEqual(plain.map((h) => h.url), ['u2', 'u3', 'u4', 'u1']);
  assert.ok(plain.every((h) => !('authorMatch' in h)));
  assert.equal(rankHits(hits, ['x'], undefined, 2).length, 2);
});

test('cleanHits: only this site\'s book pages, once each, tidied', () => {
  const biquge = adapterByName('biquge');
  const rows = [
    { title: ' 默讀 ', author: '作者：priest', latest: '', url: 'https://www.biquge.tw/book/217820.html#top' },
    { title: '默讀', author: 'priest', url: 'https://www.biquge.tw/book/217820.html' },
    { title: '廣告', url: 'https://ads.example.com/book/1.html' },
    { title: '分類', url: 'https://www.biquge.tw/sort/' },
    { title: '', url: 'https://www.biquge.tw/book/1.html' },
  ];
  assert.deepEqual(cleanHits(rows, biquge), [{ title: '默讀', author: 'priest', url: 'https://www.biquge.tw/book/217820.html' }]);
  assert.deepEqual(cleanHits(null, biquge), []);
});

test('in-page searchRows / submitSearch', async () => {
  const invoke = new Function(`return (${invokerSource(adapterByName('generic'))});`)();
  const el = (textContent, href) => ({ textContent, href });
  const row = (parts) => ({ querySelector: (sel) => parts[sel] || null });
  globalThis.document = {
    querySelectorAll: (sel) => (sel === '.card' ? [
      row({ 'a.t': el('  默讀\n ', 'https://x/book/1.html'), '.au': el(' priest ') }),
      row({ '.au': el('no link') }),
    ] : []),
  };
  assert.deepEqual(await invoke({ name: 'common.searchRows', arg: { item: '.card', link: 'a.t', author: '.au', latest: '.l' } }),
    [{ title: '默讀', url: 'https://x/book/1.html', author: 'priest', latest: '' }]);

  const input = { value: '' };
  let submitted = 0;
  const form = { querySelector: (sel) => (sel === '[name="searchkey"]' ? input : null) };
  globalThis.document = { querySelector: (sel) => (sel === 'form.s' ? form : null) };
  globalThis.HTMLFormElement = { prototype: { submit() { submitted += this === form ? 1 : 0; } } };
  assert.equal(await invoke({ name: 'common.submitSearch', arg: { form: 'form.x', field: 'searchkey', query: 'q' } }), false);
  assert.equal(await invoke({ name: 'common.submitSearch', arg: { form: 'form.s', field: 'searchkey', query: '默讀' } }), true);
  assert.equal(input.value, '默讀');
  assert.equal(submitted, 0); // deferred, so the call returns before the page navigates
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(submitted, 1);
  delete globalThis.document; delete globalThis.HTMLFormElement;
});
