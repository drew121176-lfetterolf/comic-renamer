'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile, execFileSync, spawn } = require('child_process');
const C = require('./core');

function commandExists(cmd) {
  try { execFileSync('which', [cmd], { stdio: 'ignore', timeout: 2000 }); return true; }
  catch { return false; }
}

function runExec(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, Object.assign({ maxBuffer: 4 * 1024 * 1024, timeout: 30000 }, opts), (err, stdout, stderr) => {
      if (err) return reject(Object.assign(err, { stdout, stderr }));
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

function findOcrPython() {
  const candidates = [process.env.OCR_PYTHON, '/opt/ocr-venv/bin/python3', 'python3'].filter(Boolean);
  for (const c of candidates) {
    if (c === 'python3' || fs.existsSync(c)) return c;
  }
  return 'python3';
}

async function detectGpuStatus(activeEngine = 'cpu') {
  let gpuAvailable = false;
  let gpuName = '';
  let vramMb = 0;
  try {
    const { stdout } = await runExec(
      'nvidia-smi',
      ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits'],
      { timeout: 3000 }
    );
    const first = stdout.split(/\r?\n/).map(s => s.trim()).find(Boolean);
    if (first) {
      const parts = first.split(',').map(s => s.trim());
      if (parts[0]) { gpuAvailable = true; gpuName = parts[0]; vramMb = Number(parts[1]) || 0; }
    }
  } catch {}

  const tesseractAvailable = commandExists('tesseract');
  const zbarAvailable = commandExists('zbarimg');
  const cpuOcrAvailable = tesseractAvailable;

  let gpuOcrAvailable = false;
  let easyocrAvailable = false;
  try {
    const py = findOcrPython();
    const script = path.join(__dirname, 'gpu_ocr.py');
    const { stdout } = await runExec(py, [script, '--check'], { timeout: 6000 });
    const info = JSON.parse(stdout.trim());
    easyocrAvailable = !!info.easyocrAvailable;
    gpuOcrAvailable = !!(info.easyocrAvailable && info.cudaAvailable);
    if (!gpuAvailable && info.cudaAvailable) {
      gpuAvailable = true;
      gpuName = info.deviceName || 'NVIDIA CUDA GPU';
    }
  } catch { gpuOcrAvailable = false; }

  return {
    gpuAvailable, gpuName, vramMb, cpuOcrAvailable, gpuOcrAvailable,
    easyocrAvailable, tesseractAvailable, zbarAvailable, activeEngine: activeEngine || 'cpu'
  };
}

async function extractBarcode(imagePath) {
  if (!commandExists('zbarimg')) return '';
  try {
    const { stdout } = await runExec('zbarimg', ['--raw', '-q', imagePath], { timeout: 10000 });
    const lines = stdout.split(/\r?\n/).map(s => s.replace(/\D/g, '')).filter(s => s.length >= 8);
    if (!lines.length) return '';
    const ranked = lines.slice().sort((a, b) => {
      const score = s => (s.length === 17 || s.length === 18 ? 3 : s.length === 12 || s.length === 13 ? 2 : 1);
      return score(b) - score(a) || b.length - a.length;
    });
    return ranked[0] || '';
  } catch { return ''; }
}

async function runCpuOcr(imagePath) {
  if (!commandExists('tesseract')) throw new Error('tesseract is not installed.');
  const { stdout } = await runExec('tesseract', [imagePath, 'stdout', '--psm', '11'], { timeout: 25000 });
  return String(stdout || '').trim();
}

let gpuWorkerProc = null;
let gpuWorkerReady = null;
let gpuWorkerQueue = Promise.resolve();
let gpuLineBuf = '';
let gpuResolve = null;
let gpuReject = null;

function resetGpuWorker(err) {
  if (gpuReject) {
    const rej = gpuReject; gpuResolve = null; gpuReject = null;
    rej(err || new Error('GPU OCR worker stopped'));
  }
  if (gpuWorkerProc) { try { gpuWorkerProc.kill(); } catch {} gpuWorkerProc = null; }
  gpuWorkerReady = null;
  gpuLineBuf = '';
}

function ensureGpuWorker() {
  if (gpuWorkerReady) return gpuWorkerReady;
  const script = path.join(__dirname, 'gpu_ocr.py');
  const py = findOcrPython();
  gpuWorkerReady = new Promise((resolve, reject) => {
    const proc = spawn(py, ['-u', script, '--worker'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: Object.assign({}, process.env, { EASYOCR_MODULE_PATH: process.env.EASYOCR_MODULE_PATH || '/config/ocr-models' })
    });
    gpuWorkerProc = proc;
    let settled = false;
    let readyBuf = '';
    const startupTimer = setTimeout(() => {
      if (!settled) { settled = true; resetGpuWorker(new Error('GPU OCR worker startup timed out')); reject(new Error('GPU OCR worker startup timed out')); }
    }, 60000);
    proc.stdout.on('data', chunk => {
      const text = chunk.toString('utf8');
      if (!settled) {
        readyBuf += text;
        const nl = readyBuf.indexOf('\n');
        if (nl !== -1) {
          const first = readyBuf.slice(0, nl).trim();
          gpuLineBuf = readyBuf.slice(nl + 1);
          clearTimeout(startupTimer);
          try {
            const msg = JSON.parse(first);
            if (msg.ready) { settled = true; resolve({ proc, gpu: !!msg.gpu, device: msg.device || '' }); }
            else { settled = true; resetGpuWorker(); reject(new Error(msg.error || 'GPU OCR worker failed')); }
          } catch (e) { settled = true; resetGpuWorker(); reject(e); }
        }
        return;
      }
      gpuLineBuf += text;
      let idx;
      while ((idx = gpuLineBuf.indexOf('\n')) !== -1) {
        const line = gpuLineBuf.slice(0, idx).trim();
        gpuLineBuf = gpuLineBuf.slice(idx + 1);
        if (!line) continue;
        if (gpuResolve) {
          const res = gpuResolve, rej = gpuReject;
          gpuResolve = null; gpuReject = null;
          try { res(JSON.parse(line)); } catch (e) { rej(e); }
        }
      }
    });
    proc.on('error', err => { clearTimeout(startupTimer); if (!settled) { settled = true; reject(err); } resetGpuWorker(err); });
    proc.on('exit', () => { clearTimeout(startupTimer); if (!settled) { settled = true; reject(new Error('GPU OCR worker exited')); } resetGpuWorker(new Error('GPU OCR worker exited')); });
  });
  return gpuWorkerReady;
}

function runGpuOcr(imagePath) {
  const task = gpuWorkerQueue.then(async () => {
    const { proc } = await ensureGpuWorker();
    return new Promise((resolve, reject) => {
      gpuResolve = msg => {
        if (msg && msg.ok) resolve({ text: String(msg.text || '').trim(), gpu: !!msg.gpu });
        else reject(new Error((msg && msg.error) || 'GPU OCR failed'));
      };
      gpuReject = reject;
      proc.stdin.write(JSON.stringify({ path: imagePath }) + '\n');
    });
  });
  gpuWorkerQueue = task.catch(() => {});
  return task;
}

const NOISE_RE = /^(?:direct\s+edition|newsstand\s+edition|variant\s+edition|collector'?s?\s+item|approved\s+by\s+the\s+comics\s+code|comics\s+code\s+authority|rated\s+[a-z0-9+]+|parental\s+advisory|mature\s+readers|all\s+ages|teen\+?|us\s*\$|can\s*\$|uk\s*£|\$\d+(?:\.\d{2})?|\d{5,}|www\.|http)/i;

const PUB_PATTERNS = [
  { re: /\bmarvel(?:\s+comics|\s+group|\s+worldwide)?\b/i, name: 'Marvel Comics' },
  { re: /\bdc\s+black\s+label\b/i, name: 'DC Black Label' },
  { re: /\bdc(?:\s+comics|\s+entertainment|\s+universe)?\b/i, name: 'DC Comics' },
  { re: /\bimage(?:\s+comics)?\b/i, name: 'Image Comics' },
  { re: /\bdark\s+horse(?:\s+comics)?\b/i, name: 'Dark Horse Comics' },
  { re: /\bidw(?:\s+publishing)?\b/i, name: 'IDW Publishing' },
  { re: /\bboom!?\s*studios\b/i, name: 'BOOM! Studios' },
  { re: /\bdynamite(?:\s+entertainment)?\b/i, name: 'Dynamite' },
  { re: /\bvaliant(?:\s+comics|\s+entertainment)?\b/i, name: 'Valiant' },
  { re: /\bvertigo(?:\s+comics)?\b/i, name: 'Vertigo' },
  { re: /\boni\s+press\b/i, name: 'Oni Press' },
  { re: /\barchie(?:\s+comics)?\b/i, name: 'Archie Comics' },
  { re: /\bskybound\b/i, name: 'Skybound' },
  { re: /\bvault\s+comics\b/i, name: 'Vault Comics' },
  { re: /\btitan\s+comics\b/i, name: 'Titan Comics' },
  { re: /\baftershock(?:\s+comics)?\b/i, name: 'AfterShock Comics' }
];

function parseCoverText(rawText, barcode = '') {
  const text = String(rawText || '').trim();
  const lines = text.split(/\r?\n/).map(l => l.replace(/[|_~]+/g, ' ').replace(/\s+/g, ' ').trim()).filter(Boolean);
  let publisher = '';
  for (const p of PUB_PATTERNS) { if (p.re.test(text)) { publisher = p.name; break; } }
  if (!publisher) { for (const l of lines) { const p = C.publisher(l); if (p) { publisher = p; break; } } }
  let year = '';
  const yearMatch = text.match(/\b(19[3-9]\d|20[0-3]\d)\b/);
  if (yearMatch) year = yearMatch[1];
  let issue = '';
  const explicitIssue = text.match(/(?:#|no\.?\s*|issue\s+)(\d{1,4}(?:\.\d+)?)/i);
  if (explicitIssue) {
    issue = explicitIssue[1].replace(/^0+(?=\d)/, '');
  } else {
    for (const l of lines) {
      if (/\$|£|€/.test(l)) continue;
      const m = l.match(/^(\d{1,4})$/);
      if (m) { const n = Number(m[1]); if (n >= 0 && n <= 1500 && String(n) !== year) { issue = String(n); break; } }
    }
  }
  const titleLines = [];
  for (const l of lines) {
    if (NOISE_RE.test(l)) continue;
    let cleaned = l
      .replace(/(?:#|no\.?\s*|issue\s+)\d{1,4}(?:\.\d+)?/gi, ' ')
      .replace(/\$\d+(?:\.\d{2})?/g, ' ')
      .replace(/\b(?:19[3-9]\d|20[0-3]\d)\b/g, ' ')
      .replace(/\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\b/gi, ' ')
      .replace(/\s+/g, ' ').trim();
    if (!cleaned) continue;
    if (C.publisher(cleaned) || PUB_PATTERNS.some(p => cleaned.replace(p.re, '').trim().length === 0)) continue;
    for (const p of PUB_PATTERNS) { cleaned = cleaned.replace(p.re, ' ').replace(/\s+/g, ' ').trim(); }
    if (!cleaned || /^[^a-zA-Z]*$/.test(cleaned) || cleaned.length < 2) continue;
    titleLines.push(cleaned);
    if (titleLines.length >= 2) break;
  }
  let series = titleLines.join(' ').replace(/[^a-zA-Z0-9'&:\-! ]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (series && series === series.toUpperCase() && /[A-Z]/.test(series)) {
    series = series.toLowerCase().replace(/\b([a-z])/g, (_, ch) => ch.toUpperCase());
  }
  return { barcode: String(barcode || '').replace(/\D/g, ''), series, issue, publisher, year, rawText: text };
}

async function scanCoverBuffer(buffer, mimeType, opts = {}) {
  const engine = opts.engine || 'cpu';
  if (engine === 'off') return { barcode: '', text: '', parsed: parseCoverText('', ''), engineUsed: 'off' };
  if (!buffer || !buffer.length) throw new Error('No cover image bytes available.');
  const ext = mimeType === 'image/png' ? '.png' : mimeType === 'image/webp' ? '.webp' : '.jpg';
  const tmp = path.join(os.tmpdir(), 'cr-ocr-' + process.pid + '-' + crypto.randomBytes(6).toString('hex') + ext);
  fs.writeFileSync(tmp, buffer);
  try {
    const barcode = await extractBarcode(tmp);
    let text = '';
    let engineUsed = engine;
    if (engine === 'gpu') {
      try {
        const res = await runGpuOcr(tmp);
        text = res.text;
        engineUsed = res.gpu ? 'gpu' : 'gpu-cpu';
      } catch {
        text = await runCpuOcr(tmp);
        engineUsed = 'cpu-fallback';
      }
    } else {
      text = await runCpuOcr(tmp);
      engineUsed = 'cpu';
    }
    const parsed = parseCoverText(text, barcode);
    return { barcode, text, parsed, engineUsed };
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }
}

function closeWorker() {
  if (gpuWorkerProc) { try { gpuWorkerProc.stdin.write(JSON.stringify({ cmd: 'quit' }) + '\n'); } catch {} }
  resetGpuWorker();
}

module.exports = {
  detectGpuStatus,
  extractBarcode,
  runCpuOcr,
  runGpuOcr,
  parseCoverText,
  scanCoverBuffer,
  closeWorker
};
