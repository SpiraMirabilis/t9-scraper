// Three sites on one template, each with its own book ids:
//   suduguu    suduguu.com    速读谷
//   sudugu520  sudugu520.com  速读谷 (same operator; books are at different chapters)
//   deqixs     deqixs.org     得奇小说网 (a jieqi CMS behind the same skin)
//
// URL shapes (Simplified, UTF-8):
//   /<id>/                  book page with the TOC (#list); 999+ chapters go on
//                           at /<id>/p-2.html (sudugu) or /<id>/2 (deqixs)
//   /<id>/<cid>.html        reader page; the rest of the chapter is at
//                           <cid>-2.html (sudugu) or <cid>_2.html (deqixs)
//
// The last .prenext link is 下一页 inside a chapter and 下一章 on its last
// page; after the last chapter it leads to the book page (sudugu) or to
// lastchapter.php (deqixs). The h1 is "<book> > <chapter>" and marks the page:
// "(2)" from page 2 on (sudugu), "（2 / 4）" on every page (deqixs).
//
// Text quality, seen while adding these: some sudugu chapters lack characters
// (every 得 or 齐, as in 最后还是不自杀转进 for 不得不自杀转进). They are missing from
// the site's own HTML, so nothing here can restore them. deqixs has them, but
// adds watermark lines, which stripWatermarks drops.

import { searchByForm, searchByUrl } from './common.js';

const CHAPTER_PATH_RE = /^\/(\d+)\/\d+(?:[-_]\d+)?\.html$/;
const TOC_PAGE_DELAY_MS = 1000;

// deqixs's watermarks, each a line of its own, disguised in various ways:
//   请.访问.得.奇.小.说网看最新章节！地址：d\\E\\q\\i\\x\\s\\.\\o\\R\\g
//   请记住：ＷＷＷ.ＤЕＱⅰХＳ.ОＲＧ德奇小.说网、首发只有这一个站…
//   必应搜索“嘚齐小说网”可看本书最新更新章节！
//   「德」「旗」「小」「说」「网」「手打」「更新」
// and ones left by the site it copied from, with the domain already lost:
//   （请记住101??????.??????网站，观看最快的章节更新）
//   更新不易，记得分享网
const SITE_NAME_RE = /[得德嘚][奇齐旗]小说网/;
const LOST_DOMAIN_RE = /\?{4,}\.\?{4,}/;
// End-of-chapter markers the sources append (all three sites).
const TAIL_RE = /^[（(]\s*(?:本章完|还有(?:更新)?耶)\s*[）)]$/;
const isWatermark = (line) => {
  if (line.length > 80) return false; // prose around it: keep the line
  const s = line.normalize('NFKC');
  const letters = s.replace(/[^\p{L}\p{N}]/gu, '');
  return SITE_NAME_RE.test(letters) || LOST_DOMAIN_RE.test(s) || /^更新不易记得分享/.test(letters);
};
export const stripWatermarks = (lines) => lines
  .map((l) => l.replace(/[（(]请记住[^（()）]*\?{4,}[^（()）]*[）)]/g, '').trim())
  .filter((l) => l && !isWatermark(l));

// In-page half (serialized into the bundle; must be self-contained).
function makeSite(common) {
  const { textOf } = common;
  return {
    capture() {
      const h1 = document.querySelector('.submenu h1');
      const book = h1 && h1.querySelector('a');
      let title = '';
      for (let n = book && book.nextSibling; n; n = n.nextSibling) title += n.textContent || '';
      title = title.replace(/^\s*>\s*/, '').trim();
      // sudugu: "(2)" is the page number only when the URL says page 2 too
      // (chapter titles can end in "(2)" themselves).
      const page = (location.pathname.match(/-(\d+)\.html$/) || [])[1];
      if (page && title.endsWith(`(${page})`)) title = title.slice(0, -(page.length + 2)).trim();

      const con = document.querySelector('.con');
      const lines = [];
      if (con) {
        const c = con.cloneNode(true);
        c.querySelectorAll('script, style, ins, iframe').forEach((x) => x.remove());
        c.querySelectorAll('br').forEach((x) => x.replaceWith('\n'));
        c.querySelectorAll('p, div').forEach((x) => { x.prepend('\n'); x.append('\n'); });
        lines.push(...(c.textContent || '').split('\n').map((t) => t.trim()).filter(Boolean));
      }
      return { bookName: textOf(book), title, lines };
    },
    tocPage() {
      const more = document.querySelector('#pages a.gr[href]');
      return {
        bookName: textOf(document.querySelector('.item h1 a')),
        author: textOf(document.querySelector('.item a[href*="/zuozhe/"], .item a[href*="authorarticle"]'))
          .replace(/^作者[:：]\s*/, ''),
        entries: [...document.querySelectorAll('#list li a[href]')].map((a) => ({ title: textOf(a), url: a.href })),
        next: more ? more.href : null,
      };
    },
    // deqixs's error page ("错误原因：…"), else null.
    siteError() {
      const m = ((document.body && document.body.textContent) || '').match(/错误原因[:：]\s*([^\n]+)/);
      return m ? m[1].trim() : null;
    },
    nextHref() {
      const links = document.querySelectorAll('.prenext a[href]');
      const a = links[links.length - 1];
      return a && /下一[页章]/.test(a.textContent) ? a.href : null;
    },
  };
}

function makeAdapter({ name, host, search, clean = (lines) => lines }) {
  const match = (u) => u.hostname === host || u.hostname.endsWith(`.${host}`);
  const bookId = (u) => (u.pathname.match(/^\/(\d+)(?:\/|$)/) || [])[1] || null;
  const isChapterUrl = (href, id) => {
    try {
      const u = new URL(href);
      const m = match(u) && u.pathname.match(CHAPTER_PATH_RE);
      return !!m && (!id || m[1] === id);
    } catch { return false; }
  };

  // Chapters in site order, up to at least `through` of them.
  async function listChapters(ctx, url, through = Infinity) {
    const id = bookId(new URL(url));
    const chapters = [];
    const seen = new Set();
    let meta;
    for (let pageUrl = `https://www.${host}/${id}/`; ;) {
      seen.add(new URL(pageUrl).pathname);
      await ctx.goto(pageUrl);
      const { entries, next, bookName, author } = await ctx.call('tocPage');
      meta ||= { bookName, ...(author ? { author } : {}) };
      const good = entries.filter((e) => isChapterUrl(e.url, id));
      if (!good.length) throw new Error(`no chapters found on the TOC (${pageUrl})`);
      // A page past the end shows page 1 again.
      if (chapters.length && good[0].url === chapters[0].url) throw new Error(`TOC page repeats the first one (${pageUrl})`);
      for (const e of good) chapters.push({ position: chapters.length + 1, ...e });
      // On the last page the link is gone, or an empty "#".
      const n = next && new URL(next);
      if (!n || !match(n) || bookId(n) !== id || seen.has(n.pathname) || chapters.length >= through) break;
      n.hash = '';
      pageUrl = n.href;
      await ctx.sleep(TOC_PAGE_DELAY_MS);
    }
    return { ...meta, chapters };
  }

  return {
    name,
    hosts: [host], // registrable domain (subdomains included); feeds the extension manifest
    onePagePerChapter: false,
    // Chapters run to 4-14 short pages here, hence the shorter delay.
    defaults: { delayMs: 2000 },
    worlds: {},
    match,
    bookId,
    makeSite,

    searchScript: 's',
    search,

    readToc: (ctx, { url }) => listChapters(ctx, url),

    // fromChapter = 1-based position in the full TOC.
    async resolveStart(ctx, { url, fromChapter, fromUrl }) {
      if (fromUrl) return fromUrl;
      if (isChapterUrl(url) && !fromChapter) return url;
      const n = fromChapter || 1;
      const { bookName, author, chapters } = await listChapters(ctx, url, n);
      ctx.setMeta({ ...(bookName ? { bookName } : {}), ...(author ? { author } : {}) });
      const entry = chapters[n - 1];
      if (!entry) throw new Error(`chapter ${n} not found on the TOC (it has ${chapters.length})`);
      return entry.url;
    },

    isEndUrl: () => false,
    isEndAfterCapture: () => false,

    async capture(ctx) {
      const { bookName, title, lines } = await ctx.call('capture');
      if (!lines.length) return null;
      if (bookName && !ctx.meta.bookName) ctx.setMeta({ bookName });
      return { title, text: clean(lines.filter((l) => !TAIL_RE.test(l))).join('\n') };
    },

    async next(ctx) {
      const href = await ctx.call('nextHref');
      if (!isChapterUrl(href, bookId(new URL(await ctx.url())))) return 'end';
      await ctx.goto(href);
      return 'navigated';
    },

    exportMeta: (meta) => ({ bookName: meta.bookName || '', author: meta.author || '' }),
  };
}

const sudugu = (name, host) => makeAdapter({
  name,
  host,
  search: (ctx, { query }) => searchByUrl(ctx, `https://www.${host}/i/sor.aspx?key=${encodeURIComponent(query)}`,
    { item: '.item', link: 'h3 a', author: 'a[href*="/zuozhe/"]', latest: 'ul a' }),
});

export const suduguu = sudugu('suduguu', 'suduguu.com');
export const sudugu520 = sudugu('sudugu520', 'sudugu520.com');

export const deqixs = makeAdapter({
  name: 'deqixs',
  host: 'deqixs.org',
  clean: stripWatermarks,
  // A search with a single result redirects to that book's page; any other
  // answers at the form's own URL. "?form" makes that a change of URL, which is
  // how searchByForm sees that the answer came.
  // Searches less than 5 s apart get an error page, as does a query under 4
  // bytes; neither may pass for "no results".
  async search(ctx, { query }) {
    let rows;
    for (let attempt = 1; ; attempt++) {
      rows = await searchByForm(ctx, 'https://www.deqixs.org/modules/article/search.php?form',
        { form: 'form[name="articlesearch"]', field: 'searchkey' }, query,
        { item: '.item', link: 'h3 a', author: 'ul li', latest: 'ul a' });
      const error = rows.length ? null : await ctx.call('siteError');
      if (!error) break;
      if (attempt >= 3 || !/间隔/.test(error)) throw new Error(error);
      await ctx.sleep(6000);
    }
    return rows.length ? rows : ctx.call('common.searchRows',
      { item: '.item', link: 'h1 a', author: 'a[href*="authorarticle"]', latest: 'ul a' });
  },
});
