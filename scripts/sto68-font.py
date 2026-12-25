#!/usr/bin/env python3
"""Rebuild FONT_CHARS in src/sites/sto68.js after 68sto ships a new reader font.

    pip install fonttools brotli
    scripts/sto68-font.py https://www.68sto.com/storead/<slug>/read_1.html

Prints the font ids and the characters behind U+E100... in codepoint order.
The site's "song" face is a subset of Source Han Serif that keeps the original
glyph ids, so the ids are looked up in the installed Noto Serif CJK (the same
font). Check the output against a chapter: a wrong table reads as nonsense.
"""
import collections, io, re, sys, unicodedata, urllib.request
from fontTools.ttLib import TTCollection, TTFont

NOTO = '/usr/share/fonts/opentype/noto/NotoSerifCJK-Regular.ttc'


def get(url):
    req = urllib.request.Request(url, headers={'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) Chrome/140.0'})
    return urllib.request.urlopen(req, timeout=30).read()


page = get(sys.argv[1]).decode()
files = dict(re.findall(r"(/static/reader-font/[^'\")]*/((?:ya|song)-\w+)\.woff2)", page))
song = next(path for path, fid in files.items() if fid.startswith('song'))

chars = collections.defaultdict(set)
for font in TTCollection(NOTO).fonts:
    for cp, glyph in font.getBestCmap().items():
        c = unicodedata.normalize('NFKC', chr(cp))
        if len(c) == 1 and not 0x2E80 <= ord(c) < 0x2FE0:  # not a bare radical
            chars[glyph].add(c)

cmap = sorted(TTFont(io.BytesIO(get('https://www.68sto.com' + song))).getBestCmap().items())
print('font ids:', ', '.join(sorted(set(files.values()))))
print(f'first: U+{cmap[0][0]:X}  count: {len(cmap)}  contiguous: {cmap[-1][0] - cmap[0][0] + 1 == len(cmap)}')
bad = {hex(cp): sorted(chars[g]) for cp, g in cmap if len(chars[g]) != 1}
if bad:
    sys.exit(f'glyphs without exactly one character: {bad}')
print(''.join(next(iter(chars[g])) for _, g in cmap))
