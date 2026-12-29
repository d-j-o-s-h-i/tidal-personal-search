# TIDAL Personal Search

Unofficial mod for the **TIDAL desktop app** (Windows). TIDAL's search only looks
at the catalogue; this tool adds Spotify-style **prioritised own-library results**
to the search:

- your own and favourited **playlists** (by name)
- your saved **tracks** (title, artist, album)
- your saved **albums** (title, artist)
- artists you follow (name)

Own matches are prepended to the **Top results**, to each category tab
(Tracks, Albums, Artists, Playlists) and to the **search-bar quick suggestions**.
Catalogue results follow unchanged. Matching is typo tolerant.

> **Windows only.** This tool currently supports the TIDAL desktop app on Windows
> (`%LOCALAPPDATA%\TIDAL\app-*`). macOS and Linux are not supported.

## Requirements

- Windows, TIDAL desktop app installed (tested with TIDAL **2.49.0** / web client 2026.12.15)
- [Node.js](https://nodejs.org/) 20+ (install step only; uses `@electron/asar`)
- Python 3.10+ (or just double-click `install.cmd`)

## Install

1. Close TIDAL completely.
2. In this folder run `install.cmd`, or:

   ```powershell
   python apply_patch.py
   ```

   The script installs the npm dependency on first run, copies `hook.js` to
   `%APPDATA%\TIDAL\tidal-personal-search\hook.js`, backs up the original
   `resources\app.asar` as `app.asar.orig` and appends a one-line loader to
   `app/main.js` inside the asar.
3. Start TIDAL and search. The first search may take a few seconds while the
   library is downloaded and cached; later searches are instant.

Check `%APPDATA%\TIDAL\tidal-personal-search\personal-search.log` for status lines
(`hook installed`, `debugger attached`, `auth captured`, `library refreshed`,
`search injected`, `offset rewritten`).

## Update / uninstall

- **After a TIDAL update** the app installs a fresh `app-x.y.z` folder without the
  patch: close TIDAL and run `install.cmd` again.
- **Uninstall**: close TIDAL and run `python apply_patch.py --uninstall`
  (restores the original `app.asar` if no other tool is installed).

## What it does (technical)

- `apply_patch.py` / `pack_asar.mjs` / `extract_asar.mjs` add a small loader to
  `app/main.js` inside `resources/app.asar`, preserving the original unpacked
  files (`resources/win`, `node_modules/jszip`).
- On start `hook.js` registers with a shared CDP broker that attaches the Electron
  debugger to the `desktop.tidal.com` window and enables `Fetch` interception for
  the app's own search endpoints (`api.tidal.com/v2/search/`, `/v2/suggestions/`).
- The app's bearer token is read from its own requests at runtime and used to
  download the user's library from `api.tidal.com/v1`:
  `users/{id}/playlistsAndFavoritePlaylists`, `favorites/tracks`, `favorites/albums`,
  `favorites/artists`. The result is cached locally in
  `%APPDATA%\TIDAL\tidal-personal-search\library.json` and refreshed at most every
  30 minutes.
- Search responses are rewritten before the web app renders them: own matches are
  inserted at the top (up to 20 per type in tabs, up to 8 own hits on Top, max 3 per
  type; up to 6 in suggestions, max 2 per type). Duplicate catalogue rows are removed
  and counts adjusted. Load-more request offsets are corrected so pagination stays
  aligned.
- Typo tolerance: exact, compact (`my mix 2` = `my-mix-2` = `mymix2`), prefix,
  word-boundary, substring and token-prefix matches are preferred; if a section has
  no such match, a small cluster of Damerau-Levenshtein fuzzy matches is used
  (missing/extra letters, adjacent swaps, prefix typos, noise words like
  "song/album/playlist" ignored). `&` is normalised to `and`.
- Search playback behaviour is left native (playing a search result still uses
  TIDAL's related tracks/radio).

## Privacy

- Everything runs locally. No telemetry, no analytics, no third-party servers.
- The library snapshot is stored only on your PC in
  `%APPDATA%\TIDAL\tidal-personal-search\library.json`; the local log contains
  status/event lines, aggregate counts and the search text you type (never your
  access token).
- Uninstalling does not delete the local cache/log folder; delete
  `%APPDATA%\TIDAL\tidal-personal-search` manually if you want it gone.

## Tuning

Constants at the top of `hook.js` (`CFG`): caps (`listMaxPerType: 20`,
`topMaxPerType: 3`, `topMaxTotal: 8`, `suggestionsMax: 6`, `suggestionsMaxPerType: 2`),
cache age (`cacheMaxAgeMs`), refresh interval (`refreshIntervalMs`), library wait
time (`libraryWaitMs`). After editing `hook.js`, copy it to
`%APPDATA%\TIDAL\tidal-personal-search\hook.js` (or re-run `install.cmd`; no repack
is needed when the loader is already installed) and restart TIDAL.

## Self-test (optional, for debugging)

Run TIDAL from a terminal with:

```powershell
$env:TPS_SELFTEST="1"; $env:TPS_SELFTEST_QUERY="love"
& "$env:LOCALAPPDATA\TIDAL\app-2.49.0\TIDAL.exe"
```

It opens search for the query, writes the top hits and a screenshot to
`%APPDATA%\TIDAL\tidal-personal-search\`, then quits TIDAL.

## Coexistence with TIDAL Filter Player

Both tools share an identical CDP broker (stored on `globalThis.__tidalToolsBroker`)
so they can be installed together without fighting over the Electron debugger.
Install / uninstall in any order. For filtered-list playback see the companion tool
**tidal-filter-player**.

## Disclaimer

Unofficial project, not affiliated with or endorsed by TIDAL. It modifies your
local TIDAL installation (a backup `app.asar.orig` is created). TIDAL updates or
web-client changes can break the injection patterns; the hook then falls back to
serving the unmodified responses (search keeps working, own results may not show
until the patterns are updated). Use at your own risk.

## License

MIT — see `LICENSE`.
