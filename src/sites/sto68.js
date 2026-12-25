// 68sto.com (思兔小說網), Traditional. Not related to sto9.
//
// URL shapes (<slug> is the title in pinyin, e.g. RangXianMenZaiCiWeiDa):
//   /stoinfo/<slug>.html             book page with the full TOC
//   /storead/<slug>/read_<n>.html    reader page, one per chapter
//   /storead/<slug>/readend.html     where 下一章 points on the last chapter
// m.68sto.com has the same paths; jobs always use www.
//
// Two things stand between the page and its text:
//  * About a third of the chapters arrive empty and the page's own script
//    fetches the text. Until then the body holds a "正在載入本章內容" panel,
//    and after a slow or failed fetch one with a 重新載入 button.
//  * Most paragraphs replace the 200 commonest characters with private-use
//    codepoints (U+E100...) that only the site's web font can draw. FONT_CHARS
//    has them in codepoint order. It belongs to the font files named in
//    FONT_IDS; if the site ships another font, capture fails instead of
//    storing garbage. scripts/sto68-font.py makes the new table.

import { searchByUrl } from './common.js';

const FONT_IDS = ['ya-5c37d452d5'];
const FONT_FIRST = 0xe100;
const FONT_CHARS = [...'停覺長得樣明問竟沒然把青想什回進右去重無說外路知聽眼話會還讓頭熱遠她時卻後到乎只名應可紅才大手男對推吧家更人已拉來答便笑從以情音麼再因輕在了連幾過盯意口目的看放這氣少是住抬走著跑冷又裡仍等忽很啊中現果邊轉站而光前嗎臉和見聲高感低一怎好分不坐太你門叫呢左有東突白該給被多小事旁往與色慢開每起黑我年女地最似伸點個微西要些經身所快向他拿望如日能為近那道子短次打夜真搖誰心下但們間哦正像也跟就都老方出上天哪神'];
const PRIVATE_USE_RE = /[\ue000-\uf8ff]/;

const HOST = 'https://www.68sto.com';
const BOOK_RE = /^\/(?:stoinfo\/(\w+)\.html|storead\/(\w+)\/)/;
const CHAPTER_PATH_RE = /^\/storead\/\w+\/read_\d+\.html$/;

export const name = '68sto';
// Registrable domains (subdomains included); feeds the extension manifest.
export const hosts = ['68sto.com'];
export const onePagePerChapter = true;
export const defaults = { delayMs: 3000 };
export const worlds = {};
export const match = (u) => /(^|\.)68sto\.com$/i.test(u.hostname);
export const bookId = (u) => { const m = u.pathname.match(BOOK_RE); return m ? m[1] || m[2] : null; };
const isChapterUrl = (href) => {
  try { const u = new URL(href); return match(u) && CHAPTER_PATH_RE.test(u.pathname); } catch { return false; }
};
const onWww = (href) => HOST + new URL(href).pathname;

// `fonts` = the reader font files the page names, e.g. ['ya-5c37d452d5', ...].
export const decodeText = (text, fonts) => {
  if (!PRIVATE_USE_RE.test(text)) return text;
  if (!fonts.some((f) => FONT_IDS.includes(f))) {
    throw new Error(`68sto changed its reader font (now ${fonts.join(', ') || 'unknown'}): run scripts/sto68-font.py and update src/sites/sto68.js`);
  }
  return text.replace(/[\ue000-\uf8ff]/g, (c) => {
    const ch = FONT_CHARS[c.charCodeAt(0) - FONT_FIRST];
    if (!ch) throw new Error(`68sto: no character known for U+${c.charCodeAt(0).toString(16).toUpperCase()}`);
    return ch;
  });
};

// In-page half (serialized into the bundle; must be self-contained).
export function makeSite(common) {
  const { textOf } = common;
  return {
    // status: null once the text is in, else 'loading' | 'stopped'.
    // `retry` presses 重新載入 if the panel offers it.
    capture(arg) {
      const body = document.querySelector('[data-reader-body]');
      const panel = body && body.querySelector('.pt-body-status');
      if (panel) {
        const loading = panel.classList.contains('is-loading');
        const button = panel.querySelector('.pt-body-retry');
        if (arg && arg.retry && !loading && button) button.click();
        return { status: loading ? 'loading' : 'stopped', message: textOf(panel.querySelector('.pt-body-description')) };
      }
      const css = [...document.querySelectorAll('style')].map((s) => s.textContent).join('\n');
      return {
        status: null,
        locked: !!document.querySelector('.pt-read-toll'),
        bookName: textOf(document.querySelector('.pt-crumb a[href^="/stoinfo/"]')),
        title: textOf(document.querySelector('.pt-crumb a[href^="/storead/"]')),
        lines: body ? [...body.querySelectorAll('p')].map(textOf).filter(Boolean) : [],
        fonts: [...new Set([...css.matchAll(/reader-font\/[^'")]*\/([\w-]+)\.woff2/g)].map((m) => m[1]))],
      };
    },
    toc() {
      return {
        bookName: textOf(document.querySelector('h1.novelname')),
        author: textOf(document.querySelector('a[href^="/authors/"]')),
        // The first list on the page is just the latest chapters.
        entries: [...document.querySelectorAll('.pt-chapter-cont-detail.full a[href*="/read_"]')]
          .map((a) => ({ title: a.title || textOf(a), url: a.href })),
      };
    },
    nextHref() {
      const a = document.querySelector('a[data-reader-next][href]');
      return a ? a.href : null;
    },
  };
}

// Title search. With no match the site lists popular books instead, which
// come out as inexact hits.
export const searchScript = 't';
export const search = (ctx, { query }) =>
  searchByUrl(ctx, `${HOST}/search/result.html?searchkey=${encodeURIComponent(query)}`, {
    item: '.pt-search-results .pt-rank-detail', link: '.title a[href^="/stoinfo/"]',
    author: 'a[href^="/authors/"]', latest: '.search-latest a',
  });

export async function readToc(ctx, { url }) {
  await ctx.goto(`${HOST}/stoinfo/${bookId(new URL(url))}.html`);
  const { bookName, author, entries } = await ctx.call('toc');
  const chapters = entries.filter((e) => isChapterUrl(e.url)).map((e, i) => ({ position: i + 1, ...e }));
  if (!chapters.length) throw new Error('no chapters found on the TOC');
  return { bookName, ...(author ? { author } : {}), chapters };
}

// fromChapter = 1-based position in the full TOC.
export async function resolveStart(ctx, { url, fromChapter, fromUrl }) {
  if (fromUrl) return onWww(fromUrl);
  if (isChapterUrl(url) && !fromChapter) return onWww(url);
  const n = fromChapter || 1;
  const { bookName, author, chapters } = await readToc(ctx, { url });
  ctx.setMeta({ ...(bookName ? { bookName } : {}), ...(author ? { author } : {}) });
  const entry = chapters[n - 1];
  if (!entry) throw new Error(`chapter ${n} not found on the TOC (it has ${chapters.length})`);
  return entry.url;
}

export const isEndUrl = (url) => /\/readend\.html$/.test(new URL(url).pathname);
export const isEndAfterCapture = () => false;

// The page's own fetch gives up after 10 s, so poll past that, then press
// 重新載入 every 5 s. Text that never loads fails the job (a retry resumes it)
// rather than ending or leaving a hole in the book.
const LOAD_TRIES = 45;
export async function capture(ctx) {
  let r = await ctx.call('capture');
  for (let i = 1; r.status; i++) {
    if (i > LOAD_TRIES) throw new Error(`the chapter text did not load at ${await ctx.url()}: ${r.message}`);
    await ctx.sleep(1000);
    r = await ctx.call('capture', { retry: i % 5 === 0 });
  }
  if (r.locked) throw new Error(`the chapter is behind 68sto's paywall: ${await ctx.url()}`);
  if (!r.lines.length) return null;
  if (r.bookName && !ctx.meta.bookName) ctx.setMeta({ bookName: r.bookName });
  return { title: r.title, text: decodeText(r.lines.join('\n'), r.fonts) };
}

export async function next(ctx) {
  const href = await ctx.call('nextHref');
  if (!isChapterUrl(href)) return 'end';
  await ctx.goto(href);
  return 'navigated';
}

export const exportMeta = (meta) => ({ bookName: meta.bookName || '', author: meta.author || '' });
