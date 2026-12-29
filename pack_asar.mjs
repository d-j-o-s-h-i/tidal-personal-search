// Repack an extracted TIDAL app directory into an app.asar, preserving the
// original unpacked files (resources/win, node_modules/jszip) and replacing
// app/main.js with the patched copy.
// usage: node pack_asar.mjs <srcDir> <outAsar> <newAppMainJs>
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createPackageFromStreams, extractFile } from '@electron/asar';

const [, , srcDir, outAsar, newMainJs] = process.argv;
if (!srcDir || !outAsar || !newMainJs) {
  console.error('usage: node pack_asar.mjs <srcDir> <outAsar> <newAppMainJs>');
  process.exit(1);
}

const UNPACK_ROOTS = ['resources/win', 'node_modules/jszip'];
const newMain = fs.readFileSync(newMainJs);

function isUnpacked(relPosix) {
  return UNPACK_ROOTS.some((r) => relPosix === r || relPosix.startsWith(r + '/'));
}

const streams = [];
function walk(dir, relBase) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const ent of entries) {
    const abs = path.join(dir, ent.name);
    const rel = relBase ? path.join(relBase, ent.name) : ent.name;
    const relPosix = rel.split(path.sep).join('/');
    const st = fs.lstatSync(abs);
    const unpacked = isUnpacked(relPosix);
    if (st.isDirectory()) {
      streams.push({ path: rel, type: 'directory', unpacked });
      walk(abs, rel);
    } else if (st.isSymbolicLink()) {
      streams.push({
        path: rel,
        type: 'link',
        unpacked,
        stat: st,
        symlink: fs.readlinkSync(abs),
        streamGenerator: () => Readable.from([]),
      });
    } else if (st.isFile()) {
      if (relPosix === 'app/main.js') {
        const stat = { size: newMain.length, mode: st.mode };
        streams.push({
          path: rel,
          type: 'file',
          unpacked,
          stat,
          streamGenerator: () => Readable.from([newMain]),
        });
      } else {
        streams.push({
          path: rel,
          type: 'file',
          unpacked,
          stat: st,
          streamGenerator: () => fs.createReadStream(abs),
        });
      }
    }
  }
}
walk(srcDir, '');

if (fs.existsSync(outAsar)) fs.rmSync(outAsar, { force: true });
if (fs.existsSync(outAsar + '.unpacked')) fs.rmSync(outAsar + '.unpacked', { recursive: true, force: true });

await createPackageFromStreams(outAsar, streams);

// Verify: app/main.js in the new archive must contain the fresh content.
const mainBack = extractFile(outAsar, 'app/main.js').toString('utf8');
if (mainBack !== newMain.toString('utf8')) {
  console.error('verification failed: packed app/main.js differs from the patched copy');
  process.exit(2);
}
const unpackedEntries = fs.existsSync(outAsar + '.unpacked')
  ? fs.readdirSync(outAsar + '.unpacked', { recursive: true }).length
  : 0;
console.log(JSON.stringify({ ok: true, outAsar, size: fs.statSync(outAsar).size, unpackedEntries }));
