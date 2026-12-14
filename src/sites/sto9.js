// sto9.com (思兔閱讀) — same jieqi-style CMS as twkan/69shuba, served in
// Traditional UTF-8.
//
// URL shapes:
//   /book/<id>.html              book detail page
//   /book/<id>/index.html        TOC (#allchapter li[data-num=N]; collapsed
//                                until #loadmore fetches /ajax_novels/chapterlist/<id>.html)
//   /txt/<id>/<chapterId>.html   reader page (body is loose text + <br> in div.txtnav)
//   /txt/<id>/end.html           where 下一章 points on the last chapter
//
// Junk in the text: an inline domain watermark with a random emoji inserted
// around or inside "sto9.com" (e.g. "sto🎶9.com最新最快的章節更新",
// "閱讀更多內容，盡在st🍉o9.com"), plus a trailing "（還有更新耶）" on every
// chapter and occasional "(本章完)".

import { jieqiRows } from './common.js';

const BOOK_RE = /^\/(?:txt|book)\/(\d+)/;
const CHAPTER_PATH_RE = /^\/txt\/\d+\/\d+(?:_\d+)?(?:\.html)?$/i;
const isEnd = (u) => /end\.html/i.test(u.href);
const isChapterUrl = (href) => {
  try {
    const u = new URL(href);
    return CHAPTER_PATH_RE.test(u.pathname) && !isEnd(u);
  } catch { return false; }
};

export const name = 'sto9';
// Registrable domains (subdomains included); feeds the extension manifest.
export const hosts = ['sto9.com'];
export const onePagePerChapter = false;
export const defaults = { delayMs: 3000 };
export const match = (u) => /(^|\.)sto9\.com$/i.test(u.hostname);
export const bookId = (u) => (u.pathname.match(BOOK_RE) || [])[1] || null;

// In-page half (serialized into the bundle; must be self-contained).
export function makeSite(common) {
  const { textOf } = common;
  // Inside div.txtnav the chapter text is loose text nodes and <br>s, mixed
  // with these non-body blocks and ad wrappers.
  const JUNK_SELECTOR = 'h1, .txtinfo, .txtright, #txtright, .txtad, .txtcenter, ' +
    '.contentadv, .bottom-ad, .bottom-ad2, .page1, [id^="tips_"], ' +
    'div:has(script, ins, iframe, .pubadx-slot), script, style, noscript, ins, iframe';
  const JUNK_LINE = /^[（(]?(?:本章完|還有更新耶|还有更新耶)[）)]?$/;
  // Domain watermarks split "sto9.com" with a random emoji (and optional VS16).
  const WATERMARK_RE = /s[^\w\u3400-\u9fff]*t[^\w\u3400-\u9fff]*o[^\w\u3400-\u9fff]*9[^\w\u3400-\u9fff]*[.\uff0e][^\w\u3400-\u9fff]*c[^\w\u3400-\u9fff]*o[^\w\u3400-\u9fff]*m/i;

  const isJunkLine = (l) => JUNK_LINE.test(l) || (l.length <= 60 && WATERMARK_RE.test(l));

  const grabContent = () => {
    const root = document.getElementById('txtcontent0') || document.querySelector('div.txtnav');
    if (!root) return null;
    const clone = root.cloneNode(true);
    clone.querySelectorAll(JUNK_SELECTOR).forEach((el) => el.remove());
    clone.querySelectorAll('br').forEach((br) => br.replaceWith('\n'));
    const lines = (clone.textContent || '').split('\n')
      .map((l) => l.replace(/[\u00a0\u2003]/g, ' ').trim())
      .filter((l) => l && !isJunkLine(l));
    return lines.length ? lines.join('\n') : null;
  };

  return {
    async capture() {
      let text = grabContent();
      for (let i = 0; !text && i < 3; i++) { // slow-load fallback only
        await new Promise((r) => setTimeout(r, 800));
        text = grabContent();
      }
      return {
        title: textOf(document.querySelector('div.txtnav h1')),
        text,
        bookName: textOf(document.querySelector('.bread a[href*="/book/"]')),
      };
    },
    // The TOC shows only the first/last chapters until #loadmore is clicked.
    // Returns true if there was something to expand.
    expandToc() {
      const more = document.getElementById('loadmore');
      if (!more || more.offsetParent === null) return false;
      more.click();
      return true;
    },
    hasLoadMore() {
      const more = document.getElementById('loadmore');
      return !!(more && more.offsetParent !== null);
    },
    // Every TOC entry, in order. data-num is the 1-based TOC position.
    tocEntries() {
      return [...document.querySelectorAll('#allchapter li[data-num] a[href]')].map((a) => ({
        position: parseInt(a.closest('li').getAttribute('data-num'), 10),
        title: textOf(a),
        url: a.href,
      }));
    },
    bookName() {
      return textOf(document.querySelector('.bread a[href*="/book/"]'));
    },
    nextChapterHref() {
      const a = [...document.querySelectorAll('.page1 a[href]')]
        .find((x) => /下一[章页頁]/.test(x.textContent || ''));
      if (a) return a.href;
      for (const sel of ['#next_url', 'a#pt_next', 'a.next', 'a[rel="next"]']) {
        const el = document.querySelector(sel);
        if (el && el.href) return el.href;
      }
      return null;
    },
  };
}

export const worlds = {};

// Title search. The POST form redirects to this URL.
export const searchScript = 't';
export async function search(ctx, { query }) {
  await ctx.goto(`https://sto9.com/search/${encodeURIComponent(query)}/1.html`);
  return jieqiRows(ctx);
}

// Full chapter list. The TOC expands over XHR when #loadmore is clicked, so
// poll until it finishes loading and the count settles.
export async function readToc(ctx, { url }) {
  const u = new URL(url);
  await ctx.goto(`${u.origin}/book/${bookId(u)}/index.html`);
  const before = (await ctx.call('tocEntries')).filter((e) => isChapterUrl(e.url)).length;
  const expanded = await ctx.call('expandToc');
  let entries = [], stable = 0;
  for (let i = 0; i < 25 && stable < 2; i++) {
    await ctx.sleep(800);
    const next = (await ctx.call('tocEntries')).filter((e) => isChapterUrl(e.url));
    const stillCollapsed = expanded && next.length <= before && await ctx.call('hasLoadMore');
    stable = !stillCollapsed && next.length && next.length === entries.length ? stable + 1 : 0;
    entries = next;
  }
  if (!entries.length) throw new Error('no chapters found on the TOC');
  if (expanded && entries.length <= before && await ctx.call('hasLoadMore')) {
    throw new Error(`TOC did not expand (still ${entries.length} entries)`);
  }
  return {
    bookName: await ctx.call('bookName'),
    chapters: entries.sort((a, b) => a.position - b.position),
  };
}

// fromChapter = a TOC position (as returned by readToc). Positions can skip
// numbers, so this takes the first entry at or after it.
export async function resolveStart(ctx, { url, fromChapter, fromUrl }) {
  if (fromUrl) return fromUrl;
  if (isChapterUrl(url) && !fromChapter) return url;
  const n = fromChapter || 1;
  const { bookName, chapters } = await readToc(ctx, { url });
  if (bookName && !ctx.meta.bookName) ctx.setMeta({ bookName });
  const entry = chapters.find((c) => c.position >= n);
  if (!entry) throw new Error(`no TOC entry at or after position ${n} (last is ${chapters[chapters.length - 1].position})`);
  return entry.url;
}

export const isEndUrl = (url) => isEnd(new URL(url));

export async function capture(ctx) {
  const r = await ctx.call('capture');
  if (!r.text) return null;
  if (r.bookName && !ctx.meta.bookName) ctx.setMeta({ bookName: r.bookName });
  return { title: r.title, text: r.text };
}

export const isEndAfterCapture = async (ctx) => isEndUrl(await ctx.url());

// On the last chapter 下一章 points at /txt/<id>/end.html.
export async function next(ctx) {
  const href = await ctx.call('nextChapterHref');
  if (!href || !isChapterUrl(href)) return 'end';
  await ctx.goto(href);
  return 'navigated';
}

export const exportMeta = (meta) => ({ bookName: meta.bookName || '' });
