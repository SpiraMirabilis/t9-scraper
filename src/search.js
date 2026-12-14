// Title search across the sites (POST /search): the pure parts. The job body
// is runSearchJob in runner.js; each adapter's `search(ctx, {query})` returns
// raw rows [{title, url, author?, latest?}] from the site's own search page.
import * as OpenCC from 'opencc-js';
import { normTitle } from './nu.js';
import { adapterFor } from './sites/index.js';

const tw2cn = OpenCC.Converter({ from: 'tw', to: 'cn' });
const hk2cn = OpenCC.Converter({ from: 'hk', to: 'cn' });
const cn2tw = OpenCC.Converter({ from: 'cn', to: 'tw' });
export const toSimplified = (s) => hk2cn(tw2cn(s || ''));

// Titles compare ignoring script, spaces, punctuation and case.
export const titleKey = (s) => normTitle(toSimplified(s));

// What to type into a Simplified site and into a Traditional one. A name the
// caller gave in Traditional is used as it is (converting Simplified up is
// the lossy direction); otherwise the first name is converted.
export function queryForms(names) {
  const list = names.map((n) => (n || '').trim()).filter(Boolean);
  const trad = list.find((n) => toSimplified(n) !== n);
  return { simplified: toSimplified(trad || list[0]), traditional: trad || cn2tw(list[0]) };
}

// Drop rows that aren't a book of this site (ads, other hosts) and repeats.
export function cleanHits(rows, adapter) {
  const seen = new Set();
  const out = [];
  for (const r of rows || []) {
    const title = (r.title || '').replace(/\s+/g, ' ').trim();
    if (!title || !r.url || adapterFor(r.url) !== adapter) continue;
    const u = new URL(r.url); u.hash = '';
    if (seen.has(u.href)) continue;
    seen.add(u.href);
    const author = (r.author || '').replace(/^作者[:：]\s*/, '').trim();
    const latest = (r.latest || '').trim();
    out.push({ title, ...(author ? { author } : {}), url: u.href, ...(latest ? { latest } : {}) });
  }
  return out;
}

export const MAX_HITS = 20;

// Mark each hit: exact = its title is one of the names; authorMatch (only when
// an author was given and the site shows one). Exact hits first, the right
// author before the wrong one, otherwise in the site's own order.
export function rankHits(hits, names, author, max = MAX_HITS) {
  const wanted = new Set(names.map(titleKey).filter(Boolean));
  const who = author ? titleKey(author) : '';
  const marked = hits.map((h, i) => ({
    ...h,
    exact: wanted.has(titleKey(h.title)),
    ...(who && h.author ? { authorMatch: titleKey(h.author) === who } : {}),
    i,
  }));
  const score = (h) => (h.exact ? 0 : 4) + (h.authorMatch === true ? 0 : h.authorMatch === undefined ? 1 : 2);
  return marked.sort((a, b) => score(a) - score(b) || a.i - b.i).slice(0, max).map(({ i, ...h }) => h);
}
