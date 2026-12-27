// Copies the installer + portable exe from eb-output/ (rebuildable) to release/ and prints sizes.
import fs from 'node:fs'; import path from 'node:path'; import crypto from 'node:crypto';
const W = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const v = JSON.parse(fs.readFileSync(path.join(W, 'package.json'), 'utf8')).version;
const rel = path.join(W, 'release'); fs.mkdirSync(rel, { recursive: true });
for (const f of ['Comic-Renamer-Setup-' + v + '.exe', 'Comic-Renamer-' + v + '-portable.exe']) {
  const src = path.join(W, 'eb-output', f); fs.copyFileSync(src, path.join(rel, f));
  const b = fs.readFileSync(src); console.log(f, b.length, 'bytes sha256', crypto.createHash('sha256').update(b).digest('hex'));
}
