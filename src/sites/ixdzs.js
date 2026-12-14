// ixdzs (爱下电子书). ixdzs8.com serves Simplified; ixdzs.tw and ixdzs.hk are
// the same template in Traditional. Jobs stay on whichever host the job URL
// names.
//
// URL shapes:
//   /read/<book>/            book detail page. Since 2026-11 the HTML's .clist
//                            (oldest first) holds only the first 80 chapters;
//                            clicking the 目录 heading (h2.catalog-toggle)
//                            POSTs /novel/html and fills in the rest ~400 ms
//                            later. The heading says 共N章, which counts the
//                            list's volume labels too (<li>正文</li>, no link).
//   /read/<book>/p<n>.html   reader page
//   /read/<book>/end.html    where 下一章 points on the last chapter
//   /book/<title>            the same book page under its title (the site's
//                            own links use it); <link rel=canonical> there
//                            names /read/<book>/, which is where jobs go.
//
// A cold session first gets a "正在验证浏览器" page that JS-redirects to
// ?challenge=<token> and back to the page; common.isChallenged waits it out.

import { searchByUrl } from './common.js';

const CHAPTER_PATH_RE = /^\/read\/\d+\/p\d+\.html$/;

export const name = 'ixdzs';
// Registrable domains (subdomains included); feeds the extension manifest.
export const hosts = ['ixdzs8.com', 'ixdzs.tw', 'ixdzs.hk'];
export const onePagePerChapter = false;
export const defaults = { delayMs: 3000 };
export const match = (u) => /(^|\.)(ixdzs8\.com|ixdzs\.tw|ixdzs\.hk)$/i.test(u.hostname);
const numericId = (u) => (u.pathname.match(/^\/read\/(\d+)(?:\/|$)/) || [])[1] || null;
// The title of a /book/<title> URL, decoded.
const aliasTitle = (u) => {
  const m = u.pathname.match(/^\/book\/([^/]+)\/?$/);
  if (!m) return null;
  try { return decodeURIComponent(m[1]); } catch { return m[1]; }
};
// For a /book/<title> URL this is the title: the number is only on the page
// (readToc reports it as the result's book).
export const bookId = (u) => numericId(u) || aliasTitle(u);
const isChapterUrl = (href) => {
  try { return CHAPTER_PATH_RE.test(new URL(href).pathname); } catch { return false; }
};

// In-page half (serialized into the bundle; must be self-contained).
export function makeSite(common) {
  const { textOf } = common;
  const JUNK_RE = /^[（(]?本章完[）)]?$/;

  const grabContent = () => {
    const sec = document.querySelector('article.page-content section');
    if (!sec) return null;
    const lines = [...sec.querySelectorAll(':scope > p')]
      .map((p) => (p.textContent || '').replace(/ /g, ' ').trim())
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
      return {
        title: textOf(document.querySelector('h1.page-d-name')) ||
          textOf(document.querySelector('article.page-content h3')),
        text,
        bookName: textOf(document.querySelector('#page-toolbar .page-opt-header h2')),
      };
    },
    // Opens the 目录 accordion, which loads the full list over XHR.
    expandToc() {
      const h = document.querySelector('h2.catalog-toggle');
      if (!h) return false;
      h.click();
      return true;
    },
    // The 共N章 count in the 目录 heading, or null.
    tocTotal() {
      const m = textOf(document.querySelector('h2.catalog .sub-text-r')).match(/共\s*(\d+)\s*章/);
      return m ? parseInt(m[1], 10) : null;
    },
    // Items in the full list, volume labels included: what 共N章 counts.
    tocItemCount() {
      return document.querySelectorAll('.clist ul.u-chapter > li').length;
    },
    // The full list (.cfirst above it is the latest-10 teaser, newest first).
    tocEntries() {
      return [...document.querySelectorAll('.clist ul.u-chapter a[href]')]
        .map((a) => ({ title: textOf(a), url: a.href }));
    },
    tocMeta() {
      return {
        bookName: textOf(document.querySelector('.novel .n-text h1')),
        author: textOf(document.querySelector('.novel .n-text a.bauthor')),
      };
    },
    canonicalHref() {
      const l = document.querySelector('link[rel="canonical"][href]');
      return l ? l.href : null;
    },
    nextChapterHref() {
      const a = document.querySelector('.chapter-act a.chapter-next[href]');
      return a ? a.href : null;
    },
  };
}

export const worlds = {};

// Title search, on the Simplified host.
export const searchScript = 's';
export const search = (ctx, { query }) =>
  searchByUrl(ctx, `https://ixdzs8.com/bsearch?q=${encodeURIComponent(query)}`,
    { item: 'ul.u-list li.burl', link: 'h3.bname a', author: '.bauthor a', latest: '.l-chapter' });

// Full chapter list from the book page. Position = fromChapter value.
export async function readToc(ctx, { url }) {
  const u = new URL(url);
  let id = numericId(u);
  if (!id) { // /book/<title>: the page's canonical link has the number
    await ctx.goto(url);
    const canonical = await ctx.call('canonicalHref');
    try { id = numericId(new URL(canonical)); } catch { /* none */ }
    if (!id) throw new Error(`no /read/<book>/ canonical link on ${u.pathname}`);
  }
  await ctx.goto(`${u.origin}/read/${id}/`);
  const total = await ctx.call('tocTotal');
  await ctx.call('expandToc');
  // Done when the list reaches 共N章 (items, volume labels included); without
  // that count, when it stops growing.
  let entries = [], items = 0, stable = 0;
  for (let i = 0; i < 25; i++) {
    await ctx.sleep(400);
    const next = (await ctx.call('tocEntries')).filter((e) => isChapterUrl(e.url));
    stable = next.length && next.length === entries.length ? stable + 1 : 0;
    entries = next;
    items = await ctx.call('tocItemCount');
    if (total ? items >= total : stable >= 3) break;
    if (i === 12 && items < (total || Infinity)) await ctx.call('expandToc'); // retry once
  }
  if (!entries.length) throw new Error('no chapters found on the TOC');
  if (total && items < total) {
    throw new Error(`TOC only loaded ${items} of ${total} items (${entries.length} chapters)`);
  }
  const { bookName, author } = await ctx.call('tocMeta');
  return {
    book: id,
    bookName,
    ...(author ? { author } : {}),
    chapters: entries.map((e, i) => ({ position: i + 1, ...e })),
  };
}

// fromChapter = 1-based position in the full TOC.
export async function resolveStart(ctx, { url, fromChapter, fromUrl }) {
  if (fromUrl) return fromUrl;
  if (isChapterUrl(url) && !fromChapter) return url;
  const n = fromChapter || 1;
  const { bookName, author, chapters } = await readToc(ctx, { url });
  const patch = {};
  if (bookName && !ctx.meta.bookName) patch.bookName = bookName;
  if (author && !ctx.meta.author) patch.author = author;
  if (Object.keys(patch).length) ctx.setMeta(patch);
  const entry = chapters[n - 1];
  if (!entry) throw new Error(`chapter ${n} not found on the TOC (it has ${chapters.length})`);
  return entry.url;
}

export const isEndUrl = () => false;

export async function capture(ctx) {
  const r = await ctx.call('capture');
  if (!r.text) return null;
  if (r.bookName && !ctx.meta.bookName) ctx.setMeta({ bookName: r.bookName });
  return { title: r.title, text: r.text };
}

export const isEndAfterCapture = () => false;

// On the last chapter 下一章 leads to /read/<book>/end.html.
export async function next(ctx) {
  const href = await ctx.call('nextChapterHref');
  if (!href || !isChapterUrl(href)) return 'end';
  await ctx.goto(href);
  return 'navigated';
}

export const exportMeta = (meta) => ({ bookName: meta.bookName || '', author: meta.author || '' });
