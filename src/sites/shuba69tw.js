// 69shuba.tw (69書吧), Traditional. Unrelated to 69shuba.com's CMS despite the
// name: different templates, ids and URL shapes.
//
// URL shapes:
//   /book/<id>/                    book detail page
//   /indexlist/<id>/[<page>/]      TOC, 100 chapters a page, oldest first; a
//                                  page past the end answers with the last one
//   /read/<id>/<chapterId>[_<n>]   reader page (_2 = second page of a chapter;
//                                  the h1 ends "(n / m)", which common.js strips)
//
// The site hides its links. A reader page's text, and the targets of its
// prev/next buttons, come in an encoded blob that an inline script unpacks at
// load, so the DOM has the full text but 下一章 is href="javascript:;". The
// script also binds the arrow keys, so next() presses ArrowRight, like twkan.
// TOC entries are <span>s whose URLs sit in a similar blob; see tocPage.

import { searchByForm } from './common.js';

const CHAPTER_PATH_RE = /^\/read\/(\d+)\/\d+(?:_\d+)?\/?$/;
const TOC_PAGE_SIZE = 100;
const TOC_PAGE_DELAY_MS = 1000;

export const name = '69shubatw';
// Registrable domains (subdomains included); feeds the extension manifest.
export const hosts = ['69shuba.tw'];
export const onePagePerChapter = false;
export const defaults = { delayMs: 3000 };
export const match = (u) => /(^|\.)69shuba\.tw$/i.test(u.hostname);
export const bookId = (u) =>
  (u.pathname.match(/^\/(?:book|indexlist|read)\/(\d+)(?:\/|$)/) || [])[1] || null;
const isChapterUrl = (href, id) => {
  try {
    const u = new URL(href);
    const m = match(u) && u.pathname.match(CHAPTER_PATH_RE);
    return !!m && (!id || m[1] === id);
  } catch { return false; }
};

// In-page half (serialized into the bundle; must be self-contained).
export function makeSite(common) {
  const { textOf } = common;
  const JUNK_RE = /^[（(]?本章完[）)]?$/;

  // Body paragraphs are <p>s in #nr1, with ad blocks (div.reader-ad) between.
  const grabContent = () => {
    const lines = [...document.querySelectorAll('#nr1 p')]
      .filter((p) => !p.closest('noscript, .reader-ad'))
      .map((p) => (p.textContent || '').replace(/\u00a0/g, ' ').trim())
      .filter((t) => t && !JUNK_RE.test(t));
    return lines.length ? lines.join('\n') : null;
  };

  return {
    async capture() {
      let text = grabContent();
      for (let i = 0; !text && i < 3; i++) { // slow-load fallback only
        await new Promise((r) => setTimeout(r, 800));
        text = grabContent();
      }
      // No breadcrumb; the page title is "<book>(<author>)_<chapter>（1 / 1）_<book>".
      const m = (document.title || '').match(/^(.+?)\(([^()]*)\)_/);
      return {
        title: textOf(document.querySelector('#nr_title')),
        text,
        bookName: m ? m[1] : '',
        author: m ? m[2] : '',
      };
    },
    // 下一章 / 下一頁, or 書末頁 on the last chapter.
    nextLabel() { return textOf(document.querySelector('#pb_next')); },
    bookMeta() {
      const meta = (key) => {
        const el = document.querySelector(`meta[property="og:novel:${key}"]`);
        return el ? el.content : '';
      };
      return { bookName: meta('book_name'), author: meta('author') };
    },
    // One TOC page: { page, start, total, entries: [{ title, url }] }, or
    // { error }. Runs in the main world (see worlds).
    //
    // The entries' URLs are encoded, with names, keys and even the cipher
    // changing on every load, so they aren't decoded here. Instead the page is
    // fetched again and its own inline script runs against that parsed,
    // detached copy with a stand-in window; the click handler it
    // registers is called for each entry (as a ctrl-click, which opens a new
    // tab) and the URL it tries to open is noted. The live page isn't touched.
    async tocPage({ url }) {
      const res = await fetch(url, { credentials: 'same-origin' });
      if (!res.ok) return { error: `HTTP ${res.status}` };
      const doc = new DOMParser().parseFromString(await res.text(), 'text/html');
      const items = [...doc.querySelectorAll('ul.last9 .ch-item, ul.last9 a[href*="/read/"]')];
      if (!items.length) return { error: 'no chapter entries' };

      const list = items[0].closest('ul');
      const clicks = [];
      list.addEventListener = (type, fn) => { if (type === 'click') clicks.push(fn); };
      let opened = null;
      const fakeLocation = {
        set href(u) { opened = u; }, get href() { return url; },
        assign(u) { opened = u; }, replace(u) { opened = u; },
      };
      const fakeWindow = {
        open(u) { opened = u; return null; }, location: fakeLocation, document: doc,
        addEventListener() {}, atob: (s) => atob(s),
      };
      const script = list.id && [...doc.querySelectorAll('script:not([src])')]
        .find((s) => s.textContent.includes(`"${list.id}"`));
      if (script) new Function('window', 'document', 'location', script.textContent)(fakeWindow, doc, fakeLocation);

      const entries = items.map((el) => {
        const href = el.getAttribute('href');
        opened = href && !/^javascript:/i.test(href) ? href : null;
        if (!opened) {
          for (const fn of clicks) {
            fn({ type: 'click', isTrusted: true, target: el, button: 0, ctrlKey: true, preventDefault() {}, stopPropagation() {} });
          }
        }
        return { title: textOf(el), url: opened ? new URL(opened, url).href : null };
      });

      // The page picker's options are position ranges: "101 - 177章".
      const ranges = [...doc.querySelectorAll('#indexselect-top option')]
        .map((o) => ({ m: textOf(o).match(/(\d+)\s*-\s*(\d+)/), selected: o.hasAttribute('selected') }));
      const at = ranges.findIndex((r) => r.selected);
      if (!ranges.length) return { page: 1, start: 1, total: entries.length, entries };
      const last = ranges[ranges.length - 1];
      if (at < 0 || !ranges[at].m || !last.m) return { error: 'unreadable page picker' };
      return { page: at + 1, start: Number(ranges[at].m[1]), total: Number(last.m[2]), entries };
    },
  };
}

// tocPage runs the site's own script, which needs the page's world: the
// extension's isolated world doesn't allow new Function.
export const worlds = { tocPage: 'main' };

// Title search: a POST form on the home page.
export const searchScript = 't';
export const search = (ctx, { query }) =>
  searchByForm(ctx, 'https://69shuba.tw/', { form: 'form[name="t_frmsearch"]', field: 'searchkey' }, query,
    { item: 'table.list-item', link: '.article a[href*="/book/"]', author: '.article .mr15' });

const openBook = async (ctx, u) => {
  await ctx.goto(`${u.origin}/book/${bookId(u)}/`);
  return ctx.call('bookMeta');
};

// TOC page n, checked: every entry must have got a chapter URL of this book.
async function fetchTocPage(ctx, u, n) {
  const id = bookId(u);
  const url = `${u.origin}/indexlist/${id}/${n > 1 ? `${n}/` : ''}`;
  let r = await ctx.call('tocPage', { url });
  if (r.error) { // maybe a challenge: load it as a page, which waits those out
    await ctx.goto(url);
    r = await ctx.call('tocPage', { url });
  }
  if (r.error) throw new Error(`TOC page ${n}: ${r.error}`);
  const bad = r.entries.filter((e) => !isChapterUrl(e.url, id));
  if (bad.length) {
    throw new Error(`TOC page ${n}: no chapter URL for ${bad.length} of ${r.entries.length} entries (did the site's link script change?)`);
  }
  return { ...r, entries: r.entries.map((e, i) => ({ position: r.start + i, ...e })) };
}

// Full chapter list. Position = fromChapter value.
export async function readToc(ctx, { url }) {
  const u = new URL(url);
  const { bookName, author } = await openBook(ctx, u);
  const chapters = [];
  let total = 0;
  for (let n = 1; ; n++) {
    await ctx.sleep(TOC_PAGE_DELAY_MS);
    const r = await fetchTocPage(ctx, u, n);
    if (r.page !== n || r.start !== chapters.length + 1) {
      throw new Error(`TOC page ${n} came back as page ${r.page}, starting at ${r.start} (expected ${chapters.length + 1})`);
    }
    chapters.push(...r.entries);
    total = r.total;
    if (chapters.length >= total) break;
  }
  return { bookName, ...(author ? { author } : {}), chapters };
}

// fromChapter = 1-based position in the full TOC; only its TOC page is read.
export async function resolveStart(ctx, { url, fromChapter, fromUrl }) {
  if (fromUrl) return fromUrl;
  if (isChapterUrl(url) && !fromChapter) return url;
  const n = fromChapter || 1;
  const u = new URL(url);
  const { bookName, author } = await openBook(ctx, u);
  const patch = {};
  if (bookName && !ctx.meta.bookName) patch.bookName = bookName;
  if (author && !ctx.meta.author) patch.author = author;
  if (Object.keys(patch).length) ctx.setMeta(patch);
  const { entries, total } = await fetchTocPage(ctx, u, Math.ceil(n / TOC_PAGE_SIZE));
  const entry = entries.find((e) => e.position === n);
  if (!entry) throw new Error(`chapter ${n} not found on the TOC (it has ${total})`);
  return entry.url;
}

export const isEndUrl = () => false;

export async function capture(ctx) {
  const r = await ctx.call('capture');
  if (!r.text) return null;
  const patch = {};
  if (r.bookName && !ctx.meta.bookName) patch.bookName = r.bookName;
  if (r.author && !ctx.meta.author) patch.author = r.author;
  if (Object.keys(patch).length) ctx.setMeta(patch);
  return { title: r.title, text: r.text };
}

export const isEndAfterCapture = () => false;

// Only the button's label tells the last chapter (書末頁). A key that does
// nothing on any other page is an error, not the end of the book.
export async function next(ctx) {
  if (!/下一[章页頁]/.test(await ctx.call('nextLabel'))) return 'end';
  const id = bookId(new URL(await ctx.url()));
  for (let attempt = 0; attempt < 2; attempt++) {
    if (await ctx.navigateBy(() => ctx.pressKey('ArrowRight'))) {
      return isChapterUrl(await ctx.url(), id) ? 'navigated' : 'end';
    }
  }
  throw new Error(`the next-chapter key did nothing on ${await ctx.url()}`);
}

export const exportMeta = (meta) => ({ bookName: meta.bookName || '', author: meta.author || '' });
