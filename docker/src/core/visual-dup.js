'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const C = require('./core');

const SENSITIVITY_THRESHOLDS = { strict: 4, normal: 8, loose: 12 };

function thresholdForSensitivity(sensitivity) {
  return SENSITIVITY_THRESHOLDS[sensitivity] || SENSITIVITY_THRESHOLDS.normal;
}

function hammingDistance(hexA, hexB) {
  if (!hexA || !hexB || hexA.length !== 16 || hexB.length !== 16) return 64;
  let x = BigInt('0x' + hexA) ^ BigInt('0x' + hexB);
  let dist = 0;
  while (x > 0n) { x &= x - 1n; dist++; }
  return dist;
}

function similarityPercent(dist) {
  return Math.max(0, Math.min(100, Math.round((1 - dist / 64) * 100)));
}

function dhashFromGray9x8(pixels) {
  if (!pixels || pixels.length < 72) throw new Error('Invalid 9x8 grayscale buffer');
  let bits = 0n;
  for (let row = 0; row < 8; row++) {
    const off = row * 9;
    for (let col = 0; col < 8; col++) {
      bits = (bits << 1n) | (pixels[off + col] > pixels[off + col + 1] ? 1n : 0n);
    }
  }
  return bits.toString(16).padStart(16, '0');
}

function findPython() {
  const candidates = [process.env.OCR_PYTHON, '/opt/ocr-venv/bin/python3', 'python3'].filter(Boolean);
  for (const c of candidates) {
    if (c === 'python3' || fs.existsSync(c)) return c;
  }
  return 'python3';
}

let workerProc = null;
let workerReady = null;
let workerFailed = false;
let workerQueue = Promise.resolve();
let lineBuffer = '';
let pendingResolve = null;
let pendingReject = null;

function resetWorker(err) {
  if (pendingReject) {
    const rej = pendingReject;
    pendingResolve = null;
    pendingReject = null;
    rej(err || new Error('dHash worker stopped'));
  }
  if (workerProc) { try { workerProc.kill(); } catch {} workerProc = null; }
  workerReady = null;
  lineBuffer = '';
}

function ensureWorker() {
  if (workerFailed) return Promise.reject(new Error('PIL worker unavailable'));
  if (workerReady) return workerReady;
  const script = path.join(__dirname, 'dhash_worker.py');
  workerReady = new Promise((resolve, reject) => {
    const proc = spawn(findPython(), ['-u', script], { stdio: ['pipe', 'pipe', 'pipe'] });
    workerProc = proc;
    let settled = false;
    let readyBuf = '';
    proc.stdout.on('data', chunk => {
      const text = chunk.toString('utf8');
      if (!settled) {
        readyBuf += text;
        const nl = readyBuf.indexOf('\n');
        if (nl !== -1) {
          const firstLine = readyBuf.slice(0, nl).trim();
          lineBuffer = readyBuf.slice(nl + 1);
          try {
            const msg = JSON.parse(firstLine);
            if (msg.ready) { settled = true; resolve(proc); }
            else { settled = true; workerFailed = true; resetWorker(); reject(new Error(msg.error || 'dHash worker not ready')); }
          } catch (e) { settled = true; workerFailed = true; resetWorker(); reject(e); }
        }
        return;
      }
      lineBuffer += text;
      let idx;
      while ((idx = lineBuffer.indexOf('\n')) !== -1) {
        const line = lineBuffer.slice(0, idx).trim();
        lineBuffer = lineBuffer.slice(idx + 1);
        if (!line) continue;
        if (pendingResolve) {
          const res = pendingResolve, rej = pendingReject;
          pendingResolve = null; pendingReject = null;
          try { res(JSON.parse(line)); } catch (e) { rej(e); }
        }
      }
    });
    proc.on('error', err => { if (!settled) { settled = true; workerFailed = true; reject(err); } resetWorker(err); });
    proc.on('exit', () => { if (!settled) { settled = true; workerFailed = true; reject(new Error('dHash worker exited before ready')); } resetWorker(new Error('dHash worker exited')); });
  });
  return workerReady;
}

function hashWithPilWorker(buffer) {
  const task = workerQueue.then(async () => {
    const proc = await ensureWorker();
    return new Promise((resolve, reject) => {
      pendingResolve = msg => {
        if (msg && msg.ok && msg.hash) resolve({ hash: msg.hash, width: msg.width || 0, height: msg.height || 0 });
        else reject(new Error((msg && msg.error) || 'Failed to compute dHash'));
      };
      pendingReject = reject;
      proc.stdin.write(JSON.stringify({ b64: buffer.toString('base64') }) + '\n');
    });
  });
  workerQueue = task.catch(() => {});
  return task;
}

function hashWithFfmpeg(buffer, ext = '.jpg') {
  return new Promise((resolve, reject) => {
    const tmp = path.join(os.tmpdir(), 'cr-dhash-' + process.pid + '-' + crypto.randomBytes(6).toString('hex') + ext);
    try { fs.writeFileSync(tmp, buffer); } catch (e) { return reject(e); }
    execFile(
      'ffmpeg',
      ['-v', 'error', '-i', tmp, '-frames:v', '1', '-vf', 'scale=9:8:flags=lanczos,format=gray', '-f', 'rawvideo', 'pipe:1'],
      { encoding: 'buffer', maxBuffer: 64 * 1024, timeout: 15000 },
      (err, stdout) => {
        try { fs.unlinkSync(tmp); } catch {}
        if (err || !stdout || stdout.length < 72) return reject(err || new Error('ffmpeg dHash failed'));
        resolve({ hash: dhashFromGray9x8(stdout), width: 0, height: 0 });
      }
    );
  });
}

async function computeCoverHash(buffer, mimeType) {
  if (!buffer || !buffer.length) throw new Error('Empty cover buffer');
  const ext = mimeType === 'image/png' ? '.png' : mimeType === 'image/webp' ? '.webp' : '.jpg';
  try {
    return await hashWithPilWorker(buffer);
  } catch {
    return await hashWithFfmpeg(buffer, ext);
  }
}

function pickSuggestedKeepId(items) {
  const rank = it => {
    const pixels = (it.width || 0) * (it.height || 0);
    const fmt = it.format === '.cbz' ? 2 : it.format === '.cbr' ? 1 : 0;
    const isVariant = (it.tags && it.tags.length > 0) ? 0 : 1;
    return [isVariant, pixels, it.size || 0, fmt, -(it.id || 0)];
  };
  const sorted = items.slice().sort((a, b) => {
    const ra = rank(a), rb = rank(b);
    for (let i = 0; i < ra.length; i++) { if (rb[i] !== ra[i]) return rb[i] - ra[i]; }
    return 0;
  });
  return sorted[0] ? sorted[0].id : null;
}

function groupVisualDuplicates(items, sensitivity = 'normal') {
  const threshold = thresholdForSensitivity(sensitivity);
  const valid = (items || []).filter(it => it && typeof it.hash === 'string' && it.hash.length === 16);
  const n = valid.length;
  if (n < 2) return [];
  const parent = new Int32Array(n);
  for (let i = 0; i < n; i++) parent[i] = i;
  const find = x => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
  const union = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) parent[rb] = ra; };
  for (let i = 0; i < n; i++) {
    const hi = valid[i].hash;
    for (let j = i + 1; j < n; j++) {
      if (hammingDistance(hi, valid[j].hash) <= threshold) union(i, j);
    }
  }
  const buckets = new Map();
  for (let i = 0; i < n; i++) {
    const r = find(i);
    if (!buckets.has(r)) buckets.set(r, []);
    buckets.get(r).push(valid[i]);
  }
  const groups = [];
  let gIdx = 0;
  for (const members of buckets.values()) {
    if (members.length < 2) continue;
    gIdx++;
    const suggestedKeepId = pickSuggestedKeepId(members);
    const anchor = members.find(m => m.id === suggestedKeepId) || members[0];
    let minSim = 100;
    const enriched = members.map(m => {
      const dist = m.id === anchor.id ? 0 : hammingDistance(anchor.hash, m.hash);
      const sim = similarityPercent(dist);
      if (m.id !== anchor.id && sim < minSim) minSim = sim;
      const w = m.width || 0, h = m.height || 0;
      return Object.assign({}, m, {
        hammingDistance: dist,
        similarity: sim,
        resolution: w && h ? (w + '×' + h) : '',
        tags: m.tags || C.detectVariantTags(m.name || '')
      });
    });
    enriched.sort((a, b) => (b.id === suggestedKeepId ? 1 : 0) - (a.id === suggestedKeepId ? 1 : 0) || b.similarity - a.similarity || (b.size || 0) - (a.size || 0));
    groups.push({
      groupKey: 'vdup-' + gIdx + '-' + anchor.hash.slice(0, 8),
      anchorHash: anchor.hash,
      similarity: minSim,
      suggestedKeepId,
      classification: 'visual-duplicate',
      classificationLabel: 'Visual Duplicate (' + minSim + '% match)',
      items: enriched
    });
  }
  groups.sort((a, b) => b.similarity - a.similarity || b.items.length - a.items.length);
  return groups;
}

function closeWorker() {
  if (workerProc) { try { workerProc.stdin.write(JSON.stringify({ cmd: 'quit' }) + '\n'); } catch {} }
  resetWorker();
}

module.exports = {
  SENSITIVITY_THRESHOLDS,
  thresholdForSensitivity,
  hammingDistance,
  similarityPercent,
  dhashFromGray9x8,
  computeCoverHash,
  groupVisualDuplicates,
  closeWorker
};
