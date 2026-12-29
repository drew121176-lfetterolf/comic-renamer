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

// ---------------------------------------------------------------------------
// GPU OCR worker lifecycle (v1.3.2)
//
// The EasyOCR/PyTorch worker holds ~all of a 5 GB Quadro P2000 while it lives,
// so it is now:
//   * started lazily on the first GPU OCR job,
//   * shut down after OCR_GPU_IDLE_SECONDS (default 60) with no GPU jobs,
//     which releases all of its VRAM,
//   * respawned on demand for the next job,
//   * skipped (CPU OCR used instead) when the GPU has less than
//     OCR_GPU_MIN_FREE_MB (default 1500) MiB free,
//   * killed on container shutdown (closeWorker / SIGTERM / SIGINT / exit).
// Settings can override the env defaults via configureGpuOcr().
// ---------------------------------------------------------------------------
let gpuWorkerProc = null;      // current child process (may still be starting)
let gpuWorkerReady = null;     // Promise<{proc, gpu, device}> for the current worker
let gpuWorkerQueue = Promise.resolve();
let gpuLineBuf = '';
let gpuResolve = null;
let gpuReject = null;
let gpuPendingJobs = 0;        // jobs queued or running (including CPU-fallback decisions)
let gpuIdleTimer = null;
let gpuStopping = null;        // Promise that resolves once a stopping worker has fully exited
let gpuShuttingDown = false;
const gpuOverrides = { idleSeconds: null, minFreeMb: null };

function logOcr(msg) {
  try { console.log('[Comic Renamer] Cover OCR: ' + msg); } catch {}
}

function configureGpuOcr(opts = {}) {
  if (opts && Object.prototype.hasOwnProperty.call(opts, 'idleSeconds')) {
    const n = Number(opts.idleSeconds);
    gpuOverrides.idleSeconds = (opts.idleSeconds === null || opts.idleSeconds === '' || opts.idleSeconds === undefined || !Number.isFinite(n) || n < 0) ? null : n;
  }
  if (opts && Object.prototype.hasOwnProperty.call(opts, 'minFreeMb')) {
    const n = Number(opts.minFreeMb);
    gpuOverrides.minFreeMb = (opts.minFreeMb === null || opts.minFreeMb === '' || opts.minFreeMb === undefined || !Number.isFinite(n) || n < 0) ? null : n;
  }
}

function envNumber(name, def) {
  const raw = process.env[name];
  if (raw === undefined || raw === null || String(raw).trim() === '') return def;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : def;
}

function getGpuIdleSeconds() {
  if (gpuOverrides.idleSeconds !== null) return gpuOverrides.idleSeconds;
  return envNumber('OCR_GPU_IDLE_SECONDS', 60);
}

function getGpuMinFreeMb() {
  if (gpuOverrides.minFreeMb !== null) return gpuOverrides.minFreeMb;
  return envNumber('OCR_GPU_MIN_FREE_MB', 1500);
}

function clearGpuIdleTimer() {
  if (gpuIdleTimer) { clearTimeout(gpuIdleTimer); gpuIdleTimer = null; }
}

function scheduleGpuIdleShutdown() {
  clearGpuIdleTimer();
  if (gpuShuttingDown || !gpuWorkerProc || gpuPendingJobs > 0) return;
  const ms = Math.max(0, getGpuIdleSeconds() * 1000);
  gpuIdleTimer = setTimeout(() => {
    gpuIdleTimer = null;
    // Re-check at fire time: a new job may have arrived after this timer was scheduled.
    if (gpuPendingJobs > 0 || !gpuWorkerProc) return;
    logOcr('GPU worker idle for ' + getGpuIdleSeconds() + 's — shutting it down to free GPU memory.');
    stopGpuWorker('idle');
  }, ms);
}

// Ask the worker to quit cleanly (it frees CUDA memory on exit), then force-kill if it lingers.
// Resolves only after the process has actually exited, so a respawn never overlaps the old worker.
function stopGpuWorker(reason) {
  clearGpuIdleTimer();
  const proc = gpuWorkerProc;
  if (!proc) return gpuStopping || Promise.resolve();
  if (gpuStopping && gpuStopping.proc === proc) return gpuStopping;
  gpuWorkerReady = null; // new jobs must not reuse a worker that is shutting down
  let resolveDone;
  const done = new Promise(r => { resolveDone = r; });
  done.proc = proc;
  gpuStopping = done;
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    clearTimeout(killTimer);
    if (gpuWorkerProc === proc) { gpuWorkerProc = null; gpuLineBuf = ''; }
    if (gpuStopping === done) gpuStopping = null;
    resolveDone();
  };
  const killTimer = setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} }, 5000);
  proc.once('exit', finish);
  proc.once('close', finish);
  try { proc.stdin.write(JSON.stringify({ cmd: 'quit' }) + '\n'); } catch {}
  try { proc.stdin.end(); } catch {}
  // If it already exited, 'exit' won't fire again.
  if (proc.exitCode !== null || proc.signalCode !== null) finish();
  return done;
}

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
  const script = process.env.OCR_GPU_SCRIPT || path.join(__dirname, 'gpu_ocr.py');
  const py = findOcrPython();
  let spawnedProc = null;
  const ready = new Promise((resolve, reject) => {
    const proc = spawn(py, ['-u', script, '--worker'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: Object.assign({}, process.env, {
        EASYOCR_MODULE_PATH: process.env.EASYOCR_MODULE_PATH || '/config/ocr-models',
        OCR_GPU_MIN_FREE_MB: String(getGpuMinFreeMb()),
        PYTORCH_CUDA_ALLOC_CONF: process.env.PYTORCH_CUDA_ALLOC_CONF || 'expandable_segments:True'
      })
    });
    gpuWorkerProc = proc;
    spawnedProc = proc;
    let settled = false;
    let readyBuf = '';
    let stderrTail = '';
    proc.stderr.on('data', chunk => { stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2000); });
    proc.stdin.on('error', () => {}); // EPIPE if the worker dies mid-write; handled via 'exit'
    const isCurrent = () => gpuWorkerProc === proc;
    const startupTimer = setTimeout(() => {
      if (!settled) {
        settled = true;
        if (isCurrent()) resetGpuWorker(new Error('GPU OCR worker startup timed out'));
        reject(new Error('GPU OCR worker startup timed out'));
      }
    }, 120000);
    proc.stdout.on('data', chunk => {
      const text = chunk.toString('utf8');
      if (!settled) {
        readyBuf += text;
        const nl = readyBuf.indexOf('\n');
        if (nl !== -1) {
          const first = readyBuf.slice(0, nl).trim();
          if (isCurrent()) gpuLineBuf = readyBuf.slice(nl + 1);
          clearTimeout(startupTimer);
          try {
            const msg = JSON.parse(first);
            if (msg.ready) {
              settled = true;
              logOcr('GPU worker started on ' + (msg.device || (msg.gpu ? 'CUDA' : 'CPU')) + '.');
              resolve({ proc, gpu: !!msg.gpu, device: msg.device || '' });
            } else if (msg.busy) {
              settled = true;
              const e = new Error(msg.error || 'GPU busy');
              e.gpuBusy = true;
              e.freeMb = msg.freeMb;
              reject(e);
            } else {
              settled = true;
              if (isCurrent()) resetGpuWorker();
              reject(new Error(msg.error || 'GPU OCR worker failed'));
            }
          } catch (e) { settled = true; if (isCurrent()) resetGpuWorker(); reject(e); }
        }
        return;
      }
      if (!isCurrent()) return;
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
    proc.on('error', err => {
      clearTimeout(startupTimer);
      if (!settled) { settled = true; reject(err); }
      if (isCurrent()) resetGpuWorker(err);
    });
    proc.on('exit', (code, signal) => {
      clearTimeout(startupTimer);
      if (!settled) {
        settled = true;
        const e = new Error('GPU OCR worker exited' + (stderrTail ? ': ' + stderrTail.trim().split(/\r?\n/).pop() : ''));
        reject(e);
      }
      // Only reset if this is still the active worker; a late exit from an old
      // worker must never kill a newly spawned one.
      if (isCurrent() && !(gpuStopping && gpuStopping.proc === proc)) {
        resetGpuWorker(new Error('GPU OCR worker exited'));
      }
    });
  });
  ready.proc = spawnedProc;
  gpuWorkerReady = ready;
  ready.catch(() => {});
  return ready;
}

// Returns free VRAM in MiB, or null if it can't be determined.
async function queryFreeVramMb() {
  if (process.env.OCR_GPU_FREE_MB_OVERRIDE !== undefined && process.env.OCR_GPU_FREE_MB_OVERRIDE !== '') {
    const n = Number(process.env.OCR_GPU_FREE_MB_OVERRIDE);
    return Number.isFinite(n) ? n : null;
  }
  try {
    const { stdout } = await runExec('nvidia-smi', ['--query-gpu=memory.free', '--format=csv,noheader,nounits'], { timeout: 4000 });
    const first = stdout.split(/\r?\n/).map(s => s.trim()).find(Boolean);
    const n = Number(first);
    return Number.isFinite(n) ? n : null;
  } catch { return null; }
}

class GpuBusyError extends Error {
  constructor(msg, freeMb) { super(msg); this.gpuBusy = true; this.freeMb = freeMb; }
}

function runGpuOcr(imagePath) {
  gpuPendingJobs++;
  clearGpuIdleTimer();
  const task = gpuWorkerQueue.then(async () => {
    // Wait for any idle shutdown in progress so we never talk to a dying worker.
    if (gpuStopping) { try { await gpuStopping; } catch {} }
    if (gpuShuttingDown) throw new Error('Comic Renamer is shutting down.');

    // Busy-card check only matters when we would load the model fresh.
    if (!gpuWorkerProc) {
      const need = getGpuMinFreeMb();
      if (need > 0) {
        const free = await queryFreeVramMb();
        if (free !== null && free < need) {
          throw new GpuBusyError('GPU busy: ' + Math.round(free) + ' MiB free, need ' + Math.round(need) + ' MiB', free);
        }
      }
    }
    if (gpuStopping) { try { await gpuStopping; } catch {} }

    let proc;
    try {
      ({ proc } = await ensureGpuWorker());
    } catch (e) {
      // Worker refused to load because the card is busy: make sure it is gone.
      if (e && e.gpuBusy && gpuWorkerProc && !gpuStopping) stopGpuWorker('busy');
      throw e;
    }
    if (gpuStopping && gpuStopping.proc === proc) { await gpuStopping; return runGpuOcrInline(imagePath); }
    return sendGpuJob(proc, imagePath);
  });
  const wrapped = task.finally(() => {
    gpuPendingJobs--;
    if (gpuPendingJobs === 0) scheduleGpuIdleShutdown();
  });
  gpuWorkerQueue = wrapped.catch(() => {});
  return wrapped;
}

// Used only if the worker began stopping between ready and send (should be rare).
async function runGpuOcrInline(imagePath) {
  if (gpuStopping) { try { await gpuStopping; } catch {} }
  const { proc } = await ensureGpuWorker();
  return sendGpuJob(proc, imagePath);
}

function sendGpuJob(proc, imagePath) {
  return new Promise((resolve, reject) => {
    gpuResolve = msg => {
      if (msg && msg.ok) resolve({ text: String(msg.text || '').trim(), gpu: !!msg.gpu });
      else reject(new Error((msg && msg.error) || 'GPU OCR failed'));
    };
    gpuReject = reject;
    try { proc.stdin.write(JSON.stringify({ path: imagePath }) + '\n'); }
    catch (e) { gpuResolve = null; gpuReject = null; reject(e); }
  });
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
      } catch (err) {
        const busy = !!(err && err.gpuBusy);
        if (busy) logOcr((err.message || 'GPU busy') + ' — using CPU OCR for this cover.');
        else logOcr('GPU OCR unavailable (' + ((err && err.message) || 'unknown error') + ') — using CPU OCR for this cover.');
        text = await runCpuOcr(tmp);
        engineUsed = busy ? 'cpu-busy-fallback' : 'cpu-fallback';
      }
    } else {
      text = await runCpuOcr(tmp);
      engineUsed = 'cpu';
    }
    if (engine === 'gpu') logOcr('engine used: ' + engineUsed + '.');
    const parsed = parseCoverText(text, barcode);
    return { barcode, text, parsed, engineUsed };
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }
}

function closeWorker() {
  gpuShuttingDown = true;
  clearGpuIdleTimer();
  const proc = gpuWorkerProc;
  if (proc) {
    try { proc.stdin.write(JSON.stringify({ cmd: 'quit' }) + '\n'); } catch {}
    try { proc.stdin.end(); } catch {}
    try { proc.kill('SIGTERM'); } catch {}
  }
  resetGpuWorker();
}

function getGpuWorkerState() {
  return {
    running: !!gpuWorkerProc,
    pid: gpuWorkerProc ? gpuWorkerProc.pid : null,
    pendingJobs: gpuPendingJobs,
    stopping: !!gpuStopping,
    idleSeconds: getGpuIdleSeconds(),
    minFreeMb: getGpuMinFreeMb()
  };
}

let exitHooksInstalled = false;
function installExitHooks() {
  if (exitHooksInstalled) return;
  exitHooksInstalled = true;
  // Belt and braces: if the Node process exits for any reason, don't leave the GPU worker behind.
  process.on('exit', () => { if (gpuWorkerProc) { try { gpuWorkerProc.kill('SIGKILL'); } catch {} } });
}
installExitHooks();

module.exports = {
  detectGpuStatus,
  extractBarcode,
  runCpuOcr,
  runGpuOcr,
  parseCoverText,
  scanCoverBuffer,
  closeWorker,
  configureGpuOcr,
  getGpuWorkerState,
  queryFreeVramMb
};
