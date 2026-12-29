# TIDAL Personal Search

> **Windows only.** This tool currently supports the TIDAL desktop app on Windows
> (`%LOCALAPPDATA%\TIDAL\app-*`). macOS and Linux are not supported.

Unofficial add-on for the **TIDAL desktop app** (tested with TIDAL 2.49.0).
It makes TIDAL's search look in **your own library first**.

## Why this exists

TIDAL's built-in search only searches the big TIDAL **catalogue**. Your own
playlists, liked tracks, saved albums and followed artists are not searched.

Example (placeholder names):

- You have a playlist called **"Roadtrip"**, a saved track **"Moonlight"** and a
  saved album **"Moon Songs"**.
- **Before:** searching `roadtrip` or `moonlight` only shows catalogue results.
  Your own playlist/song/album may not appear at all.
- **After:** your matching playlist, saved track and saved album show up **first**,
  followed by the normal catalogue results. The same works in the search-bar
  quick suggestions, and small typos are tolerated.

## What you get

- Own and favourited **playlists** (matched by name)
- Saved **tracks** (title, artist, album)
- Saved **albums** (title, artist)
- Followed **artists** (name)
- Own results are placed at the top of **Top results**, each category tab
  (Tracks, Albums, Artists, Playlists) and **search suggestions**
- **Typo tolerant**: missing/extra letters, swapped letters, missing spaces
  (`mymix2` = `my mix 2` = `my-mix-2`) and filler words like "song", "album" or
  "playlist" are handled
- Catalogue results, paging/load-more and normal TIDAL playback (including
  related radio for search results) keep working as before

## Requirements

- Windows with the TIDAL desktop app installed (tested with TIDAL 2.49.0 / web client 2026.12.15)
- [Node.js](https://nodejs.org/) 20+ (install step only; downloads `@electron/asar`)
- Python 3.10+ (or simply double-click `install.cmd`)

## Install

1. **Close TIDAL completely.**
2. In this folder double-click **`install.cmd`**, or run:

   ```powershell
   python apply_patch.py
   ```

   The script downloads its Node dependency on first run, copies `hook.js` to
   `%APPDATA%\TIDAL\tidal-personal-search\hook.js`, backs up the original
   `resources\app.asar` as `app.asar.orig`, and appends a one-line loader to
   `app/main.js` inside the app archive.
3. **Start TIDAL and search.** The first search can take a few seconds while your
   library is fetched and cached; later searches are instant.

### Check it works

Log file: `%APPDATA%\TIDAL\tidal-personal-search\personal-search.log`

You should see lines like `hook installed`, `debugger attached`,
`library refreshed`, `search injected`. If you see no `search injected` line when
searching, check Troubleshooting below.

## Update and uninstall

- **TIDAL update:** TIDAL installs updates into a fresh `app-x.y.z` folder without
  the patch. Close TIDAL and run `install.cmd` again.
- **Uninstall:** close TIDAL and run `python apply_patch.py --uninstall`. This
  removes this tool's loader and restores the original `app.asar` if no other
  companion tool is installed.

## Privacy

- Runs **entirely on your PC**. No telemetry, no analytics, no third-party servers.
- The app's own session token is read from its requests at runtime and used only
  to fetch your library from TIDAL. It is never written to disk by this tool.
- Library snapshot: `%APPDATA%\TIDAL\tidal-personal-search\library.json`
  (stays local; refreshed at most every 30 minutes).
- Local log: status lines, aggregate counts and the search text you typed (never
  your access token).
- Uninstalling does not delete the cache/log folder. Delete
  `%APPDATA%\TIDAL\tidal-personal-search` manually if you want it gone.

## How it works

1. `apply_patch.py` adds a tiny loader to `app/main.js` inside
   `resources/app.asar` (preserving the archive's unpacked files).
2. On start `hook.js` uses Electron's debugger connection (CDP) to intercept
   TIDAL's own search requests to `api.tidal.com/v2/search/` and
   `/v2/suggestions/`.
3. It loads your library from TIDAL's own v1 endpoints
   (`playlistsAndFavoritePlaylists`, `favorites/tracks|albums|artists`), caches it
   locally, and matches your search client-side (exact/prefix/substring/token
   tiers first; a small fuzzy cluster only when no strong match exists).
4. Before TIDAL renders a search response, own matches are inserted at the top,
   duplicate catalogue rows are removed, totals are adjusted, and load-more
   offsets are corrected so paging stays aligned.

Limits (set in `CFG` at the top of `hook.js`): up to **20** own items per type in a
category tab, **8** own hits on Top (max **3** per type), and **6** own quick
suggestions (max **2** per type). Other settings: cache age 30 minutes, refresh
check every 10 minutes.

## Files and sizes

Sizes are approximate (1 KB = 1,000 bytes).

| File | Size | What it is |
| --- | ---: | --- |
| `hook.js` | 48.7 KB | The tool itself: library cache, matching, search injection |
| `apply_patch.py` | 7.7 KB | Installer / uninstaller / re-apply after updates |
| `pack_asar.mjs` | 3.0 KB | Repacks the patched `app.asar` (keeps unpacked files) |
| `extract_asar.mjs` | 0.4 KB | Unpacks `app.asar` for patching |
| `install.cmd` | 0.1 KB | Double-click installer |
| `package.json` | 0.3 KB | Node dependency (`@electron/asar`) |
| `package-lock.json` | 4.4 KB | Locked dependency version |
| `README.md` | 6.8 KB | This guide |
| `LICENSE` | 1.1 KB | MIT license |
| `.gitignore` | 0.1 KB | Keeps local/build files out of git |

At runtime (outside the repo, in `%APPDATA%\TIDAL\tidal-personal-search\`):
`hook.js` copy, `library.json` personal cache, `personal-search.log`. Delete that
folder to reset everything.

## Optional self-test (debugging)

With TIDAL closed, run it from a terminal:

```powershell
$env:TPS_SELFTEST="1"; $env:TPS_SELFTEST_QUERY="love"
& "$env:LOCALAPPDATA\TIDAL\app-2.49.0\TIDAL.exe"
```

It opens search for the query, writes top hits and `selftest.png` next to the log,
then quits TIDAL.

## Troubleshooting

- **Own results stopped showing after a TIDAL update:** run `install.cmd` again.
- **First search has no own results:** the library needs a few seconds to load;
  search again.
- **TIDAL web changes break the patterns:** the hook serves the original response
  unchanged (search still works, own results may not appear). Check the log for
  errors and update `hook.js` patterns.
- Companion tool: **TIDAL Filter Player** fixes playback inside filtered track
  lists. Both can be installed together in any order; they share one CDP
  connection.

## Disclaimer

Unofficial project, not affiliated with or endorsed by TIDAL. It modifies your
local TIDAL installation (a backup `app.asar.orig` is created). Use at your own
risk.

## License

MIT — see `LICENSE`.
