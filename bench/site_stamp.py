# Abliterator
# Copyright (C) 2026 David M. Berry
# SPDX-License-Identifier: GPL-3.0-or-later
"""
Stamps the website's own scripts and stylesheets, and the papers and their pictures in docs/papers/, with a hash of
their contents (site.js?v=1a2b3c4d),
in every page in docs/, so that a browser holding an older copy fetches the new one after an
update; GitHub Pages lets browsers keep a file for ten minutes. Run after changing the site:

    python3 bench/site_stamp.py

It also warns about any clip in docs/audio/ that has no spectrogram for the Listen panel (missing_spectrograms).
"""
from __future__ import annotations

import hashlib
import re
from pathlib import Path

DOCS = Path(__file__).resolve().parents[1] / "docs"
REF = re.compile(r'((?:src|href)=")([\w.-]+\.(?:js|css)|papers/[\w.-]+\.(?:pdf|webp))(?:\?v=[0-9a-f]+)?(")')


def main():
    hashes = {}
    for page in sorted([*DOCS.glob("*.html"), *DOCS.glob("drops/*.html")]):
        text = page.read_text()

        def stamp(m):
            name = m.group(2)
            f = DOCS / name
            if not f.exists():
                return m.group(0)
            if name not in hashes:
                hashes[name] = hashlib.sha256(f.read_bytes()).hexdigest()[:8]
            return f"{m.group(1)}{name}?v={hashes[name]}{m.group(3)}"

        new = REF.sub(stamp, text)
        if new != text:
            page.write_text(new)
            print(f"stamped {page.name}")
    for name, h in sorted(hashes.items()):
        print(f"  {name} {h}")
    missing_spectrograms()


def missing_spectrograms():
    """A warning for every clip in docs/audio/ with no picture in docs/spec-index.js: in a browser that cannot tap the
    sound it plays (Safari), the Listen panel draws that picture, and without one shows its resting display.
    Make them with site_media.spectrograms() (bench/site_media.py)."""
    idx = DOCS / "spec-index.js"
    keys = set(re.findall(r'"(audio/[^"]+)"\s*:', idx.read_text())) if idx.exists() else set()
    gone = sorted(p.relative_to(DOCS).as_posix() for p in (DOCS / "audio").rglob("*.mp3") if p.relative_to(DOCS).as_posix() not in keys)
    for g in gone:
        print(f"WARNING: no spectrogram for {g} (bench/site_media.py spectrograms())")


if __name__ == "__main__":
    main()
