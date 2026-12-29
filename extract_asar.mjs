// Extract an Electron app.asar archive (with its .unpacked folder alongside).
// usage: node extract_asar.mjs <archive> <destDir>
import { extractAll } from '@electron/asar';

const [, , archive, dest] = process.argv;
if (!archive || !dest) {
  console.error('usage: node extract_asar.mjs <archive> <destDir>');
  process.exit(1);
}
extractAll(archive, dest);
console.log(JSON.stringify({ ok: true, dest }));
