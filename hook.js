'use strict';
/*
 * TIDAL Personal Search
 *
 * Adds Spotify-style prioritised own-library results to the TIDAL desktop app's
 * search: own/favourited playlists, saved tracks, saved albums and followed
 * artists are matched client-side and prepended to the search response before
 * the web app renders it. Also injects own matches into the search-bar quick
 * suggestions (direct hits).
 *
 * Main-process hook. Loaded by a small loader in app/main.js (see apply_patch.py).
 * Library data is fetched directly from TIDAL with the app's own session token
 * and cached locally; nothing is sent anywhere else.
 */

const path = require('path');
const fs = require('fs');
const os = require('os');
const { app, net } = require('electron');

const ROOT = path.join(
  process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'),
  'TIDAL',
  'tidal-personal-search',
);
const CACHE_FILE = path.join(ROOT, 'library.json');
const LOG_FILE = path.join(ROOT, 'personal-search.log');
const SELFTEST = process.env.TPS_SELFTEST === '1';
const SELFTEST_QUERY = process.env.TPS_SELFTEST_QUERY || 'love';

const CFG = {
  cacheMaxAgeMs: 30 * 60 * 1000,
  refreshIntervalMs: 10 * 60 * 1000,
  listMaxPerType: 20,
  topMaxPerType: 3,
  topMaxTotal: 8,
  suggestionsMax: 6,
  suggestionsMaxPerType: 2,
  fetchConcurrency: 8,
  libraryWaitMs: 6000,
  pageSizePlaylists: 50,
  pageSizeTracks: 100,
  pageSizeAlbums: 100,
  pageSizeArtists: 100,
  logMaxBytes: 2 * 1024 * 1024,
};

const SECS = ['playlists', 'tracks', 'albums', 'artists'];
const SEC_TO_ENUM = { playlists: 'PLAYLISTS', tracks: 'TRACKS', albums: 'ALBUMS', artists: 'ARTISTS' };
const ENUM_TO_SEC = { PLAYLISTS: 'playlists', TRACKS: 'tracks', ALBUMS: 'albums', ARTISTS: 'artists' };
function nestedKey(o, key) {
  if (o == null) return '';
  let v = o[key];
  if (v == null && o.item != null) v = o.item[key];
  return v == null ? '' : String(v);
}
const ITEM_ID = {
  tracks: (o) => nestedKey(o, 'id'),
  albums: (o) => nestedKey(o, 'id'),
  artists: (o) => nestedKey(o, 'id'),
  playlists: (o) => nestedKey(o, 'uuid'),
};

const state = {
  token: null,
  tokenAt: 0,
  uid: null,
  cc: null,
  library: null,
  libraryIndex: null,
  libraryLoading: null,
  queryDeltas: new Map(),
  authLogged: false,
  installed: false,
  meToken: null,
  meLoading: null,
  lastMeTry: 0,
};

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function log(...args) {
  try {
    fs.mkdirSync(ROOT, { recursive: true });
    try {
      const st = fs.statSync(LOG_FILE);
      if (st.size > CFG.logMaxBytes) fs.truncateSync(LOG_FILE, 0);
    } catch (_) {}
    const line =
      `[${new Date().toISOString()}] ` +
      args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ') +
      '\n';
    fs.appendFileSync(LOG_FILE, line);
  } catch (_) {}
}

/* ------------------------------------------------------------------ */
/* Normalisation + matching                                            */
/* ------------------------------------------------------------------ */

// Words that users often append to a search but that are rarely part of the
// actual title/name. They are ignored when measuring fuzzy token coverage.
const NOISE_TOKENS = new Set([
  'song', 'songs', 'track', 'tracks', 'album', 'albums', 'playlist', 'playlists',
  'artist', 'artists', 'by', 'the', 'a', 'an', 'of', 'and', 'or', 'to', 'in', 'on',
  'for', 'with', 'feat', 'ft', 'featuring', 'official', 'video', 'audio', 'lyrics',
  'version', 'remix', 'edit', 'remastered', 'remaster',
]);

function normPieces(s) {
  const base = String(s == null ? '' : s)
    .replace(/&/g, ' and ')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  const m = base.match(/[\p{L}\p{N}]+/gu);
  return m || [];
}

function normText(s) {
  return normPieces(s).join(' ');
}

function queryKey(q) {
  return normText(q);
}

function makeField(raw, w) {
  const tokens = normPieces(raw);
  if (!tokens.length) return null;
  return { text: tokens.join(' '), tokens, compact: tokens.join(''), w };
}

// Optimal string alignment distance (Levenshtein + adjacent transposition).
// Returns maxD + 1 as soon as it is certain that the distance exceeds maxD.
function osaDistance(a, b, maxD) {
  if (a === b) return 0;
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > maxD) return maxD + 1;
  let prev2 = null;
  let prev = new Array(lb + 1);
  for (let j = 0; j <= lb; j++) prev[j] = j;
  for (let i = 1; i <= la; i++) {
    const cur = new Array(lb + 1);
    cur[0] = i;
    let rowMin = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= lb; j++) {
      const cb = b.charCodeAt(j - 1);
      let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ca === cb ? 0 : 1));
      if (prev2 && i > 1 && j > 1 && ca === b.charCodeAt(j - 2) && a.charCodeAt(i - 2) === cb) {
        const t = prev2[j - 2] + 1;
        if (t < v) v = t;
      }
      cur[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > maxD) return maxD + 1;
    prev2 = prev;
    prev = cur;
  }
  return prev[lb];
}

function sharesBigram(a, b) {
  if (a.length < 2 || b.length < 2) return false;
  for (let i = 0; i < a.length - 1; i++) {
    if (b.indexOf(a.slice(i, i + 2)) !== -1) return true;
  }
  return false;
}

// Damerau-Levenshtein distance between a query token and a target token,
// tolerating prefix typos as well (e.g. "exampel" -> "example").
// Returns 99 when the tokens are not similar enough.
function tokenFuzzyDist(qTok, tTok) {
  if (qTok === tTok) return 0;
  const qLen = qTok.length;
  const tLen = tTok.length;
  // Allowance is based on the typed word length, not the candidate length.
  const maxD = qLen <= 2 ? 0 : qLen <= 6 ? 1 : qLen <= 10 ? 2 : 3;
  if (Math.abs(qLen - tLen) > maxD + 1) return 99;
  if (qLen >= 6 && tLen >= 6 && !sharesBigram(qTok, tTok)) return 99;
  let best = osaDistance(qTok, tTok, maxD);
  if (best <= maxD) return best;
  if (tLen > qLen && qLen >= 3 && qTok.charCodeAt(0) === tTok.charCodeAt(0)) {
    // Query token may be a slightly misspelled prefix of a longer title token
    // (same first letter required; full-token typos may differ in first letter).
    const lo = Math.max(1, qLen - maxD);
    const hi = Math.min(tLen - 1, qLen + maxD);
    for (let pl = lo; pl <= hi; pl++) {
      const d = osaDistance(qTok, tTok.slice(0, pl), maxD);
      if (d < best) {
        best = d;
        if (best === 0) break;
      }
    }
  }
  return best <= maxD ? best : 99;
}

function fuzzyPhraseScore(qCompact, tCompact) {
  if (qCompact.length < 4 || !tCompact) return 0;
  const qLen = qCompact.length;
  const maxD = qLen <= 5 ? 1 : qLen <= 10 ? 2 : 3;
  if (Math.abs(qLen - tCompact.length) > maxD) return 0;
  if (qLen >= 6 && tCompact.length >= 6 && !sharesBigram(qCompact, tCompact)) return 0;
  const d = osaDistance(qCompact, tCompact, maxD);
  if (d > maxD) return 0;
  const sim = 1 - d / qLen;
  return 56 + 16 * sim; // 56..72, below exact/prefix/substring tiers
}

function fuzzyTokenScore(qTokens, tTokens) {
  if (!qTokens.length || !tTokens.length) return 0;
  const used = new Set();
  let coreWeight = 0;
  let matchedWeight = 0;
  let simSum = 0;
  let matched = 0;
  let coreMissing = 0;
  for (const qt of qTokens) {
    const noise = qTokens.length > 1 && NOISE_TOKENS.has(qt);
    const w = noise ? 0 : qt.length >= 4 ? 1.3 : 1;
    if (!noise) coreWeight += w;
    let bestD = 99;
    let bestJ = -1;
    for (let j = 0; j < tTokens.length; j++) {
      if (used.has(j)) continue;
      const d = tokenFuzzyDist(qt, tTokens[j]);
      if (d < bestD) {
        bestD = d;
        bestJ = j;
        if (d === 0) break;
      }
    }
    if (bestJ >= 0 && bestD < 99) {
      used.add(bestJ);
      if (!noise) matchedWeight += w;
      matched++;
      simSum += Math.max(0, 1 - bestD / Math.max(qt.length, 1));
    } else if (!noise) {
      coreMissing++;
    }
  }
  if (!coreWeight) return 0;
  const coverage = matchedWeight / coreWeight;
  const similarity = matched ? simSum / matched : 0;
  if (coreMissing === 0 && coverage >= 0.999) {
    return 54 + 12 * coverage + 8 * similarity; // ~66..74 when all tokens match
  }
  if (coreMissing <= 1 && matched > 0 && coverage >= 0.6) {
    return 42 + 16 * coverage + 6 * similarity; // ~60 and below when a core token is missing
  }
  return 0;
}

function allTokensPrefix(qTokens, tTokens) {
  if (!qTokens.length || qTokens.length > tTokens.length) return false;
  const used = new Set();
  for (const qt of qTokens) {
    let found = false;
    for (let j = 0; j < tTokens.length; j++) {
      if (used.has(j)) continue;
      if (tTokens[j].startsWith(qt)) {
        used.add(j);
        found = true;
        break;
      }
    }
    if (!found) return false;
  }
  return true;
}

function scoreField(q, qTokens, qCompact, field) {
  const t = field.text;
  if (!t) return 0;
  if (t === q) return 100;
  if (qCompact && field.compact === qCompact) return 98;
  if (t.startsWith(q)) return 96;
  let from = 0;
  let idx;
  while ((idx = t.indexOf(q, from)) !== -1) {
    if (idx === 0 || t.charCodeAt(idx - 1) === 32) return 92;
    from = idx + 1;
  }
  if (t.indexOf(q) !== -1) return 86;
  const tTokens = field.tokens;
  if (qTokens.length > 1) {
    let allExact = true;
    for (const qt of qTokens) {
      if (tTokens.indexOf(qt) === -1) {
        allExact = false;
        break;
      }
    }
    if (allExact) return 84;
  }
  if (allTokensPrefix(qTokens, tTokens)) return 78;
  if (q.length < 4) return 0;
  let best = fuzzyPhraseScore(qCompact, field.compact);
  const tok = fuzzyTokenScore(qTokens, tTokens);
  if (tok > best) best = tok;
  return best;
}

function addField(fields, raw, w) {
  const f = makeField(raw, w);
  if (f) fields.push(f);
}

function buildIndex(lib) {
  const idx = { playlists: [], tracks: [], albums: [], artists: [] };

  (lib.playlists || []).forEach((p, i) => {
    if (!p || !p.uuid) return;
    const fields = [];
    addField(fields, p.title, 1);
    if (fields.length) idx.playlists.push({ id: String(p.uuid), obj: p, i, fields });
  });

  (lib.tracks || []).forEach((t, i) => {
    if (!t || t.id == null) return;
    const fields = [];
    addField(fields, t.title, 1);
    if (Array.isArray(t.artists)) {
      for (const a of t.artists) if (a && a.name) addField(fields, a.name, 0.78);
    } else if (t.artist && t.artist.name) {
      addField(fields, t.artist.name, 0.78);
    }
    if (t.album && t.album.title) addField(fields, t.album.title, 0.55);
    if (fields.length) idx.tracks.push({ id: String(t.id), obj: t, i, fields });
  });

  (lib.albums || []).forEach((a, i) => {
    if (!a || a.id == null) return;
    const fields = [];
    addField(fields, a.title, 1);
    const artists = Array.isArray(a.artists) && a.artists.length ? a.artists : a.artist ? [a.artist] : [];
    for (const ar of artists) if (ar && ar.name) addField(fields, ar.name, 0.78);
    if (fields.length) idx.albums.push({ id: String(a.id), obj: a, i, fields });
  });

  (lib.artists || []).forEach((a, i) => {
    if (!a || a.id == null) return;
    const fields = [];
    addField(fields, a.name, 1);
    if (fields.length) idx.artists.push({ id: String(a.id), obj: a, i, fields });
  });

  state.libraryIndex = idx;
}

function queryLibrary(idx, rawQuery) {
  const out = { playlists: [], tracks: [], albums: [], artists: [] };
  if (!idx) return out;
  const q = normText(rawQuery);
  if (!q) return out;
  const exactOnly = q.length < 2;
  const qTokens = q.split(' ');
  const qCompact = q.replace(/ /g, '');

  for (const sec of SECS) {
    const arr = [];
    for (const e of idx[sec]) {
      let best = 0;
      let strong = false;
      for (const f of e.fields) {
        const s = exactOnly ? (f.text === q ? 100 : 0) : scoreField(q, qTokens, qCompact, f);
        if (s) {
          const v = s * f.w;
          if (v > best || (v === best && s >= 78 && !strong)) {
            best = v;
            strong = s >= 78;
          }
        }
      }
      if (best > 0) arr.push({ score: best, i: e.i, obj: e.obj, strong });
    }
    arr.sort((a, b) => b.score - a.score || a.i - b.i);
    out[sec] = arr;
  }
  return out;
}

// Prefer exact/prefix/substring/token matches. Only when a section has no such
// strong match at all, fall back to a small cluster of clearly-similar fuzzy
// matches (typo tolerance without flooding results with unrelated titles).
function pickOwnMatches(arr, limit) {
  if (!arr || !arr.length) return [];
  const strong = [];
  for (const x of arr) {
    if (x.strong) strong.push(x);
    if (strong.length >= limit) break;
  }
  if (strong.length) return strong;
  const top = arr[0].score;
  const floor = Math.max(62, top - 3);
  const out = [];
  for (const x of arr) {
    if (x.score < floor) break;
    out.push(x);
    if (out.length >= limit) break;
  }
  return out;
}

function adaptPlaylist(p) {
  const q = Object.assign({}, p);
  delete q.__isFavorite;
  if (q.numberOfAudioTracks == null) {
    q.numberOfAudioTracks = Math.max(0, (Number(q.numberOfTracks) || 0) - (Number(q.numberOfVideos) || 0));
  }
  if (q.numberOfVideoTracks == null) q.numberOfVideoTracks = Number(q.numberOfVideos) || 0;
  if (!Array.isArray(q.createdByArtists)) q.createdByArtists = [];
  if (!Array.isArray(q.promotedArtists)) q.promotedArtists = [];
  if (q.creator == null) q.creator = { id: state.uid != null ? Number(state.uid) || state.uid : 0 };
  return q;
}

function adaptItem(sec, obj) {
  if (sec === 'playlists') return adaptPlaylist(obj);
  return obj;
}

function topHitKey(type, value) {
  const id = value && typeof value === 'object' ? value.id != null ? value.id : value.uuid : value;
  return `${String(type || '').toUpperCase()}:${id != null ? id : ''}`;
}

function buildTopHits(matches) {
  const cands = [];
  const prio = { playlists: 0, tracks: 1, albums: 2, artists: 3 };
  for (const sec of SECS) {
    for (const m of pickOwnMatches(matches[sec], CFG.listMaxPerType)) {
      cands.push({ sec, score: m.score, i: m.i, obj: m.obj });
    }
  }
  cands.sort((a, b) => b.score - a.score || prio[a.sec] - prio[b.sec] || a.i - b.i);
  const perType = { playlists: 0, tracks: 0, albums: 0, artists: 0 };
  const picked = [];
  for (const c of cands) {
    if (picked.length >= CFG.topMaxTotal) break;
    if (perType[c.sec] >= CFG.topMaxPerType) continue;
    perType[c.sec]++;
    picked.push(c);
  }
  return picked.map((c) => ({ type: SEC_TO_ENUM[c.sec], value: adaptItem(c.sec, c.obj) }));
}

/* ------------------------------------------------------------------ */
/* API response augmentation                                           */
/* ------------------------------------------------------------------ */

function parseTypes(url) {
  const raw = url.searchParams.get('types');
  if (!raw) return ['ARTISTS', 'ALBUMS', 'TRACKS', 'VIDEOS', 'PLAYLISTS', 'UPLOADS'];
  return raw
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
}

function applySearchAugmentation(url, json) {
  const rawQuery = url.searchParams.get('query') || '';
  const offset = Number(url.searchParams.get('offset') || '0') || 0;
  const types = parseTypes(url);
  const qkey = queryKey(rawQuery);

  // Load-more pages: response is a single section object {items, limit, offset, totalNumberOfItems}
  if (offset > 0) {
    const deltas = state.queryDeltas.get(qkey);
    if (!deltas) return null;
    let delta = 0;
    for (const t of types) {
      const sec = ENUM_TO_SEC[t];
      if (sec && deltas[sec]) delta += deltas[sec];
    }
    if (delta > 0 && typeof json.totalNumberOfItems === 'number' && !json.tracks && !json.playlists && !json.albums && !json.artists) {
      json.totalNumberOfItems += delta;
      return json;
    }
    return null;
  }

  if (!state.libraryIndex) return null;
  const matches = queryLibrary(state.libraryIndex, rawQuery);
  const totalMatches =
    matches.playlists.length + matches.tracks.length + matches.albums.length + matches.artists.length;
  if (!totalMatches) return null;

  let changed = false;
  const deltas = { tracks: 0, albums: 0, artists: 0, playlists: 0 };

  for (const sec of SECS) {
    if (types.indexOf(SEC_TO_ENUM[sec]) === -1) continue;
    let own = pickOwnMatches(matches[sec], CFG.listMaxPerType).map((m) => adaptItem(sec, m.obj));
    if (!own.length) continue;

    let section = json[sec];
    if (!section || typeof section !== 'object') {
      section = json[sec] = { items: [], limit: 0, offset: 0, totalNumberOfItems: 0 };
    }
    if (!Array.isArray(section.items)) section.items = [];

    const ownIds = new Set(own.map((o) => ITEM_ID[sec](o)));
    // Drop own-playlist marker from injected objects (already done in adaptPlaylist)
    const before = section.items.length;
    const filtered = section.items.filter((it) => !ownIds.has(ITEM_ID[sec](it)));
    const removed = before - filtered.length;
    section.items = own.concat(filtered);
    section.totalNumberOfItems = Math.max(0, (Number(section.totalNumberOfItems) || 0) + own.length - removed);
    deltas[sec] = own.length - removed;
    changed = true;
  }

  const ownTop = buildTopHits(matches);
  if (ownTop.length) {
    const catalogTop = Array.isArray(json.topHits) ? json.topHits : [];
    const ownKeys = new Set(ownTop.map((h) => topHitKey(h.type, h.value)));
    const filteredTop = catalogTop.filter((h) => !ownKeys.has(topHitKey(h.type, h.value)));
    json.topHits = ownTop.concat(filteredTop);
    changed = true;
  }

  if (changed) {
    state.queryDeltas.set(qkey, deltas);
    log('search injected', {
      q: rawQuery,
      matches: {
        playlists: matches.playlists.length,
        tracks: matches.tracks.length,
        albums: matches.albums.length,
        artists: matches.artists.length,
      },
      deltas,
    });
  }
  return changed ? json : null;
}

function applySuggestionsAugmentation(url, json) {
  if (!state.libraryIndex) return null;
  const rawQuery = url.searchParams.get('query') || '';
  const matches = queryLibrary(state.libraryIndex, rawQuery);
  const secs = ['tracks', 'albums', 'playlists'];
  const cands = [];
  const prio = { playlists: 0, tracks: 1, albums: 2 };
  for (const sec of secs) {
    for (const m of pickOwnMatches(matches[sec], CFG.suggestionsMax)) {
      cands.push({ sec, score: m.score, i: m.i, obj: m.obj });
    }
  }
  if (!cands.length) return null;
  cands.sort((a, b) => b.score - a.score || prio[a.sec] - prio[b.sec] || a.i - b.i);
  const perType = { playlists: 0, tracks: 0, albums: 0 };
  const picked = [];
  for (const c of cands) {
    if (picked.length >= CFG.suggestionsMax) break;
    if (perType[c.sec] >= CFG.suggestionsMaxPerType) continue;
    perType[c.sec]++;
    picked.push(c);
  }
  const own = picked.map((c, idx) => ({
    tabPosition: idx,
    type: SEC_TO_ENUM[c.sec],
    value: adaptItem(c.sec, c.obj),
  }));
  const ownKeys = new Set(own.map((h) => topHitKey(h.type, h.value)));
  const rest = (Array.isArray(json.directHits) ? json.directHits : []).filter(
    (h) => !ownKeys.has(topHitKey(h.type, h.value)),
  );
  json.directHits = own.concat(rest);
  const ownCounts = { playlists: 0, tracks: 0, albums: 0 };
  for (const c of picked) ownCounts[c.sec]++;
  log('suggestions injected', { q: rawQuery, own: ownCounts });
  return json;
}

function rewriteSearchRequestUrl(url) {
  if (url.hostname !== 'api.tidal.com') return null;
  if (!/^\/v2\/search\/?$/.test(url.pathname)) return null;
  const offset = Number(url.searchParams.get('offset') || '0') || 0;
  if (!(offset > 0)) return null;
  const qkey = queryKey(url.searchParams.get('query') || '');
  const deltas = state.queryDeltas.get(qkey);
  if (!deltas) return null;
  const types = parseTypes(url);
  let delta = 0;
  for (const t of types) {
    const sec = ENUM_TO_SEC[t];
    if (sec && deltas[sec]) delta += deltas[sec];
  }
  if (!delta) return null;
  const newOffset = Math.max(0, offset - delta);
  if (newOffset === offset) return null;
  const u = new URL(url.toString());
  u.searchParams.set('offset', String(newOffset));
  log('offset rewritten', { q: qkey, types, offset, newOffset });
  return u.toString();
}

/* ------------------------------------------------------------------ */
/* Library cache + API fetching                                        */
/* ------------------------------------------------------------------ */

function dedupeBy(arr, keyFn) {
  const seen = new Set();
  const out = [];
  for (const it of arr || []) {
    if (!it) continue;
    const k = keyFn(it);
    if (k == null || seen.has(k)) continue;
    seen.add(k);
    out.push(it);
  }
  return out;
}

function loadCacheFromDisk() {
  try {
    const lib = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    if (lib && lib.version === 1 && Array.isArray(lib.tracks)) {
      state.library = lib;
      buildIndex(lib);
      log('cache loaded', {
        userId: lib.userId,
        ageMin: Math.round((Date.now() - (lib.fetchedAt || 0)) / 60000),
        playlists: (lib.playlists || []).length,
        tracks: lib.tracks.length,
        albums: (lib.albums || []).length,
        artists: (lib.artists || []).length,
      });
    }
  } catch (e) {
    if (e && e.code !== 'ENOENT') log('cache load failed', e.message || String(e));
  }
}

function saveCache(lib) {
  try {
    fs.mkdirSync(ROOT, { recursive: true });
    const tmp = CACHE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(lib), 'utf8');
    fs.renameSync(tmp, CACHE_FILE);
  } catch (e) {
    log('saveCache failed', e.message || String(e));
  }
}

function decodeJwt(token) {
  const p = String(token).split('.')[1];
  if (!p) return null;
  return JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
}

function v1Url(pathname, params) {
  const u = new URL('https://api.tidal.com/v1/' + pathname);
  for (const k of Object.keys(params || {})) {
    const v = params[k];
    if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, String(v));
  }
  return u.toString();
}

async function fetchJson(url, headers, timeoutMs, tries) {
  timeoutMs = timeoutMs || 25000;
  tries = tries || 3;
  let lastErr = null;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await net.fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
      if (res.ok) return await res.json();
      const txt = await res.text().catch(() => '');
      const err = new Error(`HTTP ${res.status} ${txt.slice(0, 160)}`);
      err.status = res.status;
      lastErr = err;
      if (!(res.status === 429 || res.status === 408 || res.status >= 500) || i === tries - 1) throw err;
    } catch (e) {
      lastErr = e;
      if (i === tries - 1) throw e;
      const st = e && e.status;
      if (st && !(st === 429 || st === 408 || st >= 500)) throw e;
    }
    await delay(350 * Math.pow(2, i));
  }
  throw lastErr || new Error('fetch failed');
}

async function mapPool(items, concurrency, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = [];
  const n = Math.min(concurrency, items.length);
  for (let w = 0; w < n; w++) {
    workers.push(
      (async () => {
        while (true) {
          const idx = next++;
          if (idx >= items.length) return;
          out[idx] = await fn(items[idx], idx);
        }
      })(),
    );
  }
  await Promise.all(workers);
  return out;
}

async function fetchAllPages(pathname, params, limit, headers, mapItem) {
  const first = await fetchJson(v1Url(pathname, Object.assign({}, params, { limit, offset: 0 })), headers, 25000, 3);
  const total = Math.min(Number(first.totalNumberOfItems || 0) || 0, 200000);
  const items = Array.isArray(first.items) ? first.items.slice() : [];
  const offsets = [];
  for (let off = limit; off < total; off += limit) offsets.push(off);
  if (offsets.length) {
    const pages = await mapPool(offsets, CFG.fetchConcurrency, async (off) => {
      try {
        const j = await fetchJson(v1Url(pathname, Object.assign({}, params, { limit, offset: off })), headers, 25000, 2);
        return Array.isArray(j.items) ? j.items : [];
      } catch (e) {
        log('page failed', pathname, off, e && e.message ? e.message : String(e));
        return [];
      }
    });
    for (const p of pages) for (const it of p) items.push(it);
  }
  return mapItem ? items.map(mapItem).filter(Boolean) : items;
}

async function refreshLibrary(reason) {
  if (state.libraryLoading) return state.libraryLoading;
  if (!state.token || !state.uid) return null;
  const token = state.token;
  const uid = String(state.uid);
  const cc = state.cc || 'US';
  state.libraryLoading = (async () => {
    try {
      const t0 = Date.now();
      const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
      const results = await Promise.all([
        fetchAllPages(
          `users/${uid}/playlistsAndFavoritePlaylists`,
          { countryCode: cc },
          CFG.pageSizePlaylists,
          headers,
          (it) => {
            const p = it && it.playlist ? it.playlist : null;
            if (!p || !p.uuid) return null;
            return Object.assign({}, p, { __isFavorite: it.type === 'USER_FAVORITE' });
          },
        ),
        fetchAllPages(
          `users/${uid}/favorites/tracks`,
          { countryCode: cc, order: 'DATE', orderDirection: 'DESC' },
          CFG.pageSizeTracks,
          headers,
          (it) => (it && it.item ? it.item : it),
        ),
        fetchAllPages(
          `users/${uid}/favorites/albums`,
          { countryCode: cc, order: 'DATE', orderDirection: 'DESC' },
          CFG.pageSizeAlbums,
          headers,
          (it) => (it && it.item ? it.item : it),
        ),
        fetchAllPages(
          `users/${uid}/favorites/artists`,
          { countryCode: cc, order: 'DATE', orderDirection: 'DESC' },
          CFG.pageSizeArtists,
          headers,
          (it) => (it && it.item ? it.item : it),
        ),
      ]);
      if (String(state.uid) !== uid) {
        log('uid changed during refresh; discarding');
        return state.library;
      }
      const lib = {
        version: 1,
        userId: uid,
        countryCode: cc,
        fetchedAt: Date.now(),
        playlists: dedupeBy(results[0], (p) => String(p.uuid)),
        tracks: dedupeBy(results[1], (t) => String(t.id)),
        albums: dedupeBy(results[2], (a) => String(a.id)),
        artists: dedupeBy(results[3], (a) => String(a.id)),
      };
      state.library = lib;
      buildIndex(lib);
      saveCache(lib);
      log(`library refreshed (${reason}) in ${Date.now() - t0}ms`, {
        playlists: lib.playlists.length,
        tracks: lib.tracks.length,
        albums: lib.albums.length,
        artists: lib.artists.length,
      });
      return lib;
    } catch (e) {
      log('library refresh failed', e && e.message ? e.message : String(e));
      return state.library;
    } finally {
      state.libraryLoading = null;
    }
  })();
  return state.libraryLoading;
}

function maybeRefreshLibrary(reason) {
  if (state.libraryLoading) return;
  if (!state.token || !state.uid) return;
  const lib = state.library;
  const sameUser = lib && String(lib.userId) === String(state.uid);
  if (!sameUser) {
    state.library = null;
    state.libraryIndex = null;
  }
  const stale = !sameUser || Date.now() - (lib.fetchedAt || 0) > CFG.cacheMaxAgeMs;
  if (stale) {
    refreshLibrary(reason).catch(() => {});
  }
}

async function getLibraryForRequest(waitMs) {
  if (!state.token || !state.uid) return null;
  const sameUser = state.library && String(state.library.userId) === String(state.uid);
  if (sameUser) {
    if (Date.now() - (state.library.fetchedAt || 0) > CFG.cacheMaxAgeMs) maybeRefreshLibrary('stale');
    return state.library;
  }
  if (!state.libraryLoading) maybeRefreshLibrary('missing');
  if (waitMs > 0 && state.libraryLoading) {
    await Promise.race([state.libraryLoading.catch(() => {}), delay(waitMs)]);
  }
  const lib = state.library;
  return lib && String(lib.userId) === String(state.uid) ? lib : null;
}

/* ------------------------------------------------------------------ */
/* Token / user id capture                                             */
/* ------------------------------------------------------------------ */

function headerValue(headers, name) {
  if (!headers) return null;
  const lower = String(name).toLowerCase();
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === lower) return headers[k];
  }
  return null;
}

function noteAuth(token, ccFromUrl) {
  if (!token || token.length < 16) return;
  let claims = null;
  try {
    claims = decodeJwt(token);
  } catch (_) {}
  let uid = null;
  let cc = ccFromUrl || null;
  if (claims) {
    const rawUid = claims.uid != null ? claims.uid : claims.userId != null ? claims.userId : claims.sub;
    if (rawUid != null && /^\d+$/.test(String(rawUid))) uid = String(rawUid);
    if (!cc && claims.cc) cc = String(claims.cc);
  }
  const tokenChanged = token !== state.token;
  const uidChanged = uid != null && String(uid) !== String(state.uid);
  state.token = token;
  state.tokenAt = Date.now();
  if (cc) state.cc = cc;
  if (uidChanged) {
    state.uid = String(uid);
    state.queryDeltas.clear();
    if (state.library && String(state.library.userId) !== state.uid) {
      state.library = null;
      state.libraryIndex = null;
    }
  }
  if (tokenChanged || uidChanged) {
    log('auth captured', { uid: state.uid, cc: state.cc });
    if (!uid) resolveMe(token);
    maybeRefreshLibrary('auth');
  } else if (!state.uid && tokenChanged) {
    resolveMe(token);
  } else if (!state.uid) {
    resolveMe(token);
  } else {
    maybeRefreshLibrary('check');
  }
}

// Resolve the current user id via the same endpoint the web client uses
// (GET https://login.tidal.com/oauth2/me with the bearer token).
function resolveMe(token) {
  if (!token) return Promise.resolve();
  if (state.meToken === token && state.meLoading) return state.meLoading;
  const now = Date.now();
  if (state.meToken === token && now - state.lastMeTry < 4000) return Promise.resolve();
  state.meToken = token;
  state.lastMeTry = now;
  state.meLoading = (async () => {
    try {
      const res = await net.fetch('https://login.tidal.com/oauth2/me', {
        headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' },
        signal: AbortSignal.timeout(12000),
      });
      if (!res.ok) {
        log('me request failed', res.status);
        return;
      }
      const j = await res.json();
      if (state.token !== token) return;
      const uid = j && j.userId != null ? String(j.userId) : null;
      const cc = (j && j.countryCode) || state.cc;
      if (uid && uid !== String(state.uid)) {
        state.uid = uid;
        state.queryDeltas.clear();
        if (state.library && String(state.library.userId) !== uid) {
          state.library = null;
          state.libraryIndex = null;
        }
      }
      if (cc) state.cc = String(cc);
      log('me resolved', { uid: state.uid, cc: state.cc });
      maybeRefreshLibrary('me');
    } catch (e) {
      log('me failed', e && e.message ? e.message : String(e));
    } finally {
      state.meLoading = null;
    }
  })();
  return state.meLoading;
}

function noteAuthFromHeaders(headers, urlStr) {
  const auth = headerValue(headers, 'authorization');
  if (!auth || !/^Bearer\s+/i.test(String(auth))) return;
  let cc = null;
  try {
    cc = new URL(urlStr).searchParams.get('countryCode');
  } catch (_) {}
  noteAuth(String(auth).replace(/^Bearer\s+/i, '').trim(), cc);
}

/* ------------------------------------------------------------------ */
/* CDP interception                                                    */
/* ------------------------------------------------------------------ */

const netUrls = new Map(); // requestId -> url

function onNetworkEvent(method, params) {
  if (!params) return;
  if (method === 'Network.requestWillBeSent') {
    const url = (params.request && params.request.url) || '';
    if (url.indexOf('api.tidal.com') !== -1) {
      netUrls.set(params.requestId, url);
      if (netUrls.size > 600) {
        const first = netUrls.keys().next().value;
        netUrls.delete(first);
      }
      const m = url.match(/\/v1\/users\/(\d+)\//);
      if (m && !state.uid) {
        state.uid = m[1];
        log('uid from url', state.uid);
        maybeRefreshLibrary('uid');
      }
    }
  } else if (method === 'Network.requestWillBeSentExtraInfo') {
    const url = netUrls.get(params.requestId);
    if (url) noteAuthFromHeaders(params.headers, url);
  }
}


/* ------------------------------------------------------------------ */
/* Shared CDP broker (identical in Tidal Personal Search and Tidal      */
/* Filter Player; lets both tools be installed at the same time).       */
/* ------------------------------------------------------------------ */

function installBroker(app, tool, logFn) {
  const g = globalThis;
  let broker = g.__tidalToolsBroker;
  if (!broker || broker.version !== 1) {
    broker = {
      version: 1,
      tools: [],
      windows: new WeakMap(),
      wcs: new Set(),
      logger: null,
      log: function () {},
      installed: false,
    };
    broker.register = function (t) {
      broker.tools.push(t);
      for (const wc of broker.wcs) broker.enableAll(wc).catch(() => {});
    };
    broker.send = function (wc, method, params) {
      return wc.debugger.sendCommand(method, params);
    };
    broker.enableAll = async function (wc) {
      const patterns = [];
      const seen = new Set();
      for (const t of broker.tools) {
        for (const p of t.patterns || []) {
          const k = String(p.requestStage) + '|' + p.urlPattern;
          if (seen.has(k)) continue;
          seen.add(k);
          patterns.push(p);
        }
      }
      if (patterns.length) await broker.send(wc, 'Fetch.enable', { patterns });
    };
    broker.ensureAttached = async function (wc) {
      if (!wc || (wc.isDestroyed && wc.isDestroyed())) return;
      let st = broker.windows.get(wc);
      if (st && (st.attached || st.attaching)) return;
      if (!st) {
        st = { attached: false, attaching: false };
        broker.windows.set(wc, st);
      }
      st.attaching = true;
      try {
        try {
          wc.debugger.attach('1.3');
        } catch (e) {
          const msg = String((e && e.message) || e);
          if (!/already attached/i.test(msg)) throw e;
        }
        st.attached = true;
        broker.wcs.add(wc);
        try {
          await broker.send(wc, 'Network.enable');
        } catch (e) {
          broker.log('Network.enable failed', (e && e.message) || String(e));
        }
        try {
          await broker.send(wc, 'Network.setBypassServiceWorker', { bypass: true });
        } catch (e) {
          broker.log('setBypassServiceWorker failed', (e && e.message) || String(e));
        }
        await broker.enableAll(wc);
        broker.log('debugger attached', (() => { try { return wc.getURL(); } catch (e) { return ''; } })());
      } catch (e) {
        st.attached = false;
        broker.wcs.delete(wc);
        broker.log('debugger attach failed', (e && e.message) || String(e));
      } finally {
        st.attaching = false;
      }
    };
    broker.handlePaused = async function (wc, params) {
      const isResponse = typeof params.responseStatusCode === 'number';
      const url = (params.request && params.request.url) || '';
      const method = (params.request && params.request.method) || 'GET';
      const fallback = async () => {
        try {
          if (isResponse) await broker.send(wc, 'Fetch.continueResponse', { requestId: params.requestId });
          else await broker.send(wc, 'Fetch.continueRequest', { requestId: params.requestId });
        } catch (e) {
          try {
            await broker.send(wc, 'Fetch.continueRequest', { requestId: params.requestId });
          } catch (e2) {}
        }
      };
      let owner = null;
      for (const t of broker.tools) {
        try {
          if (t.match && t.match(url, isResponse, method)) {
            owner = t;
            break;
          }
        } catch (e) {}
      }
      if (!owner || typeof owner.onPaused !== 'function') return fallback();
      try {
        await owner.onPaused(wc, params, isResponse);
      } catch (e) {
        broker.log(owner.name || 'tool', 'paused handler error', (e && e.message) || String(e));
        await fallback();
      }
    };
    broker.handleMessage = function (wc, method, params) {
      if (!params) return;
      if (method.indexOf('Network.') === 0) {
        for (const t of broker.tools) {
          if (typeof t.onNetwork === 'function') {
            try {
              t.onNetwork(method, params);
            } catch (e) {
              broker.log(t.name || 'tool', 'network handler error', (e && e.message) || String(e));
            }
          }
        }
        return;
      }
      if (method === 'Fetch.requestPaused') broker.handlePaused(wc, params).catch(() => {});
    };
    g.__tidalToolsBroker = broker;
  }
  if (typeof logFn === 'function' && !broker.logger) {
    broker.logger = logFn;
    broker.log = function () {
      try {
        logFn.apply(null, arguments);
      } catch (e) {}
    };
  }
  broker.register(tool);
  if (!broker.installed) {
    broker.installed = true;
    app.on('browser-window-created', function (event, win) {
      try {
        if (!win || !win.webContents) return;
        const wc = win.webContents;
        wc.debugger.on('message', function (ev, method, params) {
          broker.handleMessage(wc, method, params);
        });
        wc.debugger.on('detach', function (ev, reason) {
          const st = broker.windows.get(wc);
          if (st) st.attached = false;
          broker.wcs.delete(wc);
          broker.log('debugger detached', String(reason || ''));
        });
        wc.once('destroyed', function () {
          broker.wcs.delete(wc);
        });
        const maybeAttach = function (url) {
          if (typeof url === 'string' && url.indexOf('https://desktop.tidal.com') === 0) {
            broker.ensureAttached(wc).catch(function () {});
          }
        };
        wc.on('did-start-navigation', function (ev, url, isInPlace, isMainFrame) {
          if (isMainFrame) maybeAttach(url);
        });
        wc.on('did-finish-load', function () {
          maybeAttach(wc.getURL());
          const st = broker.windows.get(wc);
          if (!st || !st.attached) setTimeout(function () { maybeAttach(wc.getURL()); }, 1500);
        });
        wc.on('dom-ready', function () {
          maybeAttach(wc.getURL());
        });
        maybeAttach(wc.getURL());
      } catch (e) {
        broker.log('window hook error', (e && e.message) || String(e));
      }
    });
  }
  return broker;
}

/* ------------------------------------------------------------------ */
/* Response handling                                                    */
/* ------------------------------------------------------------------ */

function filterResponseHeaders(headers, contentType) {
  const skip = new Set([
    'content-length', 'content-encoding', 'transfer-encoding', 'connection', 'keep-alive', 'content-type',
  ]);
  const out = [];
  for (const h of headers || []) {
    const n = String((h && h.name) || '').toLowerCase();
    if (!n || skip.has(n)) continue;
    out.push({ name: h.name, value: String(h.value) });
  }
  out.push({ name: 'content-type', value: contentType || 'application/json; charset=utf-8' });
  return out;
}

async function onPaused(wc, p, isResponse) {
  const req = p.request || {};
  const urlStr = req.url || '';
  let done = false;
  const send = (method, params) => wc.debugger.sendCommand(method, params);
  const continueRequest = async (overrideUrl) => {
    if (done) return;
    done = true;
    try {
      const params = { requestId: p.requestId };
      if (overrideUrl) params.url = overrideUrl;
      await send('Fetch.continueRequest', params);
    } catch (e) {}
  };
  const continueResponse = async () => {
    if (done) return;
    done = true;
    try {
      await send('Fetch.continueResponse', { requestId: p.requestId });
    } catch (e) {
      try {
        await send('Fetch.continueRequest', { requestId: p.requestId });
      } catch (e2) {}
    }
  };
  let u;
  try {
    u = new URL(urlStr);
  } catch (e) {
    return isResponse ? continueResponse() : continueRequest();
  }
  noteAuthFromHeaders(req.headers, urlStr);
  const isSearch = /^\/v2\/search\/?$/.test(u.pathname);
  const isSuggestions = /^\/v2\/suggestions\/?$/.test(u.pathname);
  if (!isSearch && !isSuggestions) return isResponse ? continueResponse() : continueRequest();

  if (!isResponse) {
    if (isSearch && req.method === 'GET') {
      const newUrl = rewriteSearchRequestUrl(u);
      return continueRequest(newUrl);
    }
    return continueRequest();
  }
  if (p.responseStatusCode !== 200) return continueResponse();

  let bodyRes;
  try {
    bodyRes = await send('Fetch.getResponseBody', { requestId: p.requestId });
  } catch (e) {
    log('getResponseBody failed', (e && e.message) || String(e));
    return continueResponse();
  }
  const text = bodyRes.base64Encoded
    ? Buffer.from(bodyRes.body || '', 'base64').toString('utf8')
    : bodyRes.body || '';
  let json = null;
  try {
    json = JSON.parse(text);
  } catch (e) {}
  if (!json || typeof json !== 'object') return continueResponse();

  let mod = null;
  if (isSearch) {
    const offset = Number(u.searchParams.get('offset') || '0') || 0;
    if (offset > 0) {
      mod = applySearchAugmentation(u, json);
    } else {
      const lib = await getLibraryForRequest(CFG.libraryWaitMs);
      if (lib) mod = applySearchAugmentation(u, json);
    }
  } else if (isSuggestions) {
    if (state.libraryIndex && state.uid && state.library && String(state.library.userId) === String(state.uid)) {
      mod = applySuggestionsAugmentation(u, json);
    }
  }
  if (!mod) return continueResponse();
  try {
    const body = Buffer.from(JSON.stringify(mod), 'utf8').toString('base64');
    await send('Fetch.fulfillRequest', {
      requestId: p.requestId,
      responseCode: p.responseStatusCode,
      responsePhrase: p.responseStatusText || 'OK',
      responseHeaders: filterResponseHeaders(p.responseHeaders, 'application/json; charset=utf-8'),
      body,
    });
    done = true;
  } catch (e) {
    log('fulfill failed', (e && e.message) || String(e));
    done = false;
    await continueResponse();
  }
}

/* ------------------------------------------------------------------ */
/* Optional self test: TPS_SELFTEST=1 TPS_SELFTEST_QUERY="<query>"      */
/* Opens the search results page for the query, logs the top hits and   */
/* writes selftest.png, then quits. For local debugging only.           */
/* ------------------------------------------------------------------ */

function setupSelfTest() {
  if (!SELFTEST) return;
  const { BrowserWindow } = require('electron');
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  let phase = 0;
  const findWc = () => {
    const win = BrowserWindow.getAllWindows().find((w) => {
      try {
        return w.webContents && w.webContents.getURL().indexOf('https://desktop.tidal.com') === 0;
      } catch (e) {
        return false;
      }
    });
    return win ? win.webContents : null;
  };
  const run = async () => {
    if (phase) return;
    const wc = findWc();
    if (!wc || wc.isLoading()) return;
    phase = 1;
    try {
      log('SELFTEST start', wc.getURL());
      await wait(6000);
      log('SELFTEST state', {
        token: !!state.token,
        uid: state.uid,
        library: state.library
          ? {
              playlists: (state.library.playlists || []).length,
              tracks: state.library.tracks.length,
              albums: (state.library.albums || []).length,
              artists: (state.library.artists || []).length,
            }
          : null,
      });
      await wc.executeJavaScript(
        `(function(){history.pushState({},'','/search?q='+encodeURIComponent(${JSON.stringify(SELFTEST_QUERY)}));window.dispatchEvent(new PopStateEvent('popstate'));return location.href;})()`,
        true,
      );
      await wait(9000);
      const info = await wc.executeJavaScript(
        `(function(){
          var root = document.querySelector('[data-test="search-results-top"]');
          var hits = Array.prototype.slice.call(document.querySelectorAll('[data-test^="search-results-top-hit-"]'))
            .filter(function(e){ return !/-(cell|link)$/.test(e.getAttribute('data-test') || ''); })
            .slice(0, 15)
            .map(function(e){ return { dt: e.getAttribute('data-test'), txt: (e.innerText || '').replace(/\\n/g, ' | ').slice(0, 120) }; });
          return { url: location.href, hits: hits, text: (root ? root.innerText : document.body.innerText || '').slice(0, 1200) };
        })()`,
        true,
      );
      log('SELFTEST result', info);
      const img = await wc.capturePage();
      fs.writeFileSync(path.join(ROOT, 'selftest.png'), img.toPNG());
    } catch (e) {
      log('SELFTEST error', (e && e.message) || String(e));
    }
    setTimeout(() => {
      try {
        app.quit();
      } catch (e) {}
    }, 800);
  };
  app.whenReady().then(() => {
    const t = setInterval(() => {
      if (findWc()) {
        clearInterval(t);
        run();
      }
    }, 1500);
  });
}

/* ------------------------------------------------------------------ */
/* Install                                                             */
/* ------------------------------------------------------------------ */

function install() {
  if (state.installed) return;
  state.installed = true;
  try {
    fs.mkdirSync(ROOT, { recursive: true });
  } catch (e) {}
  log('hook installed', { selftest: SELFTEST });
  loadCacheFromDisk();
  try {
    installBroker(app, {
      name: 'tidal-personal-search',
      patterns: [
        { urlPattern: '*api.tidal.com/v2/search*', requestStage: 'Request' },
        { urlPattern: '*api.tidal.com/v2/search*', requestStage: 'Response' },
        { urlPattern: '*api.tidal.com/v2/suggestions*', requestStage: 'Response' },
      ],
      match: (url) => {
        try {
          const u = new URL(url);
          return u.hostname === 'api.tidal.com' && (/^\/v2\/search\/?$/.test(u.pathname) || /^\/v2\/suggestions\/?$/.test(u.pathname));
        } catch (e) {
          return false;
        }
      },
      onPaused,
      onNetwork: onNetworkEvent,
    }, log);
  } catch (e) {
    log('broker install failed', (e && e.message) || String(e));
  }
  app.whenReady().then(() => {
    const timer = setInterval(() => {
      try {
        if (!state.token || !state.uid) return;
        const lib = state.library;
        const sameUser = lib && String(lib.userId) === String(state.uid);
        if (!sameUser || Date.now() - (lib.fetchedAt || 0) > CFG.cacheMaxAgeMs) maybeRefreshLibrary('interval');
      } catch (e) {}
    }, CFG.refreshIntervalMs);
    if (timer.unref) timer.unref();
  });
  setupSelfTest();
}

module.exports = {
  install,
  _internal: { normText, queryKey, makeField, buildIndex, queryLibrary, pickOwnMatches, state },
};
