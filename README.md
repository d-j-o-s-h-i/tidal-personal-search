# TIDAL Personal Search

**Windows only** · TIDAL desktop app (tested 2.49.0) · unofficial mod

TIDAL's search only looks at its catalogue. This makes it search **your library
first**: your playlists, saved tracks, saved albums and followed artists appear
at the top of search results and quick suggestions. Typo tolerant. Catalogue
results, paging and normal TIDAL playback (radio) stay unchanged.

> **Example:** you have a playlist `Roadtrip`. Before, searching `roadtrip` only
> showed catalogue hits. After, your playlist appears first, then catalogue.

## Install

1. Close TIDAL.
2. Double-click **`install.cmd`** (or run `python apply_patch.py`). Needs Python
   3.10+ and Node.js 20+.
3. Start TIDAL and search. The first search takes a few seconds to load and cache
   your library.

After a TIDAL update: close TIDAL and run `install.cmd` again.
Uninstall: close TIDAL, run `python apply_patch.py --uninstall`.

## Files and sizes

Sizes in KB (1 KB = 1,000 bytes, rounded).

| File | Size | Purpose |
| --- | ---: | --- |
| `hook.js` | 48.7 | The tool: library cache, matching, search injection |
| `apply_patch.py` | 7.7 | Installer / uninstaller |
| `pack_asar.mjs` | 3.0 | Repacks `app.asar` |
| `extract_asar.mjs` | 0.4 | Unpacks `app.asar` |
| `install.cmd` | 0.1 | Double-click installer |
| `package-lock.json` | 4.4 | Locked Node dependency |
| `package.json` | 0.3 | Node dependency (`@electron/asar`) |
| `README.md` | 2.1 | This guide |
| `LICENSE` | 1.1 | MIT license |
| `.gitignore` | 0.1 | Ignores local/build files |

## Good to know

- **Local only:** no telemetry; library cache and log live in
  `%APPDATA%\TIDAL\tidal-personal-search\`. Delete that folder to reset.
- **Limits:** up to 20 own items per type in tabs, 8 own hits on Top (max 3 per
  type), 6 quick suggestions (max 2 per type).
- **Safe fallback:** if a TIDAL web update breaks the patterns, original search
  results are served unchanged.
- **Companion:** [TIDAL Filter Player](https://github.com/d-j-o-s-h-i/tidal-filter-player)
  fixes playback inside filtered track lists. Both install together fine.
