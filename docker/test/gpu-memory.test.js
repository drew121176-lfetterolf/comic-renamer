'use strict';
// v1.3.2 GPU memory fixes: idle worker shutdown + respawn, busy-GPU CPU fallback, no dropped jobs.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-gpu-test-'));
const spawnLog = path.join(tmp, 'spawns.log');
const fakeWorker = path.join(__dirname, 'fixtures-fake-gpu-worker.py');
const img = path.join(tmp, 'cover.jpg');
fs.writeFileSync(img, 'not-a-real-image');

process.env.OCR_PYTHON = 'python3';
process.env.OCR_GPU_SCRIPT = fakeWorker;
process.env.FAKE_SPAWN_LOG = spawnLog;

const coverOcr = require('../src/core/cover-ocr');

const spawnCount = () => { try { return fs.readFileSync(spawnLog, 'utf8').split('\n').filter(Boolean).length; } catch { return 0; } };
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return true; await sleep(25); }
  return fn();
}

describe('Comic Renamer v1.3.2 GPU worker memory fixes', () => {
  before(() => { delete process.env.OCR_GPU_FREE_MB_OVERRIDE; });
  after(() => { coverOcr.closeWorker(); fs.rmSync(tmp, { recursive: true, force: true }); });

  it('defaults: idle shutdown 60s, busy threshold 1500 MiB; env overrides', () => {
    coverOcr.configureGpuOcr({ idleSeconds: null, minFreeMb: null });
    delete process.env.OCR_GPU_IDLE_SECONDS;
    delete process.env.OCR_GPU_MIN_FREE_MB;
    let st = coverOcr.getGpuWorkerState();
    assert.equal(st.idleSeconds, 60);
    assert.equal(st.minFreeMb, 1500);
    process.env.OCR_GPU_IDLE_SECONDS = '120';
    process.env.OCR_GPU_MIN_FREE_MB = '2000';
    st = coverOcr.getGpuWorkerState();
    assert.equal(st.idleSeconds, 120);
    assert.equal(st.minFreeMb, 2000);
    coverOcr.configureGpuOcr({ idleSeconds: 5, minFreeMb: 900 });
    st = coverOcr.getGpuWorkerState();
    assert.equal(st.idleSeconds, 5);
    assert.equal(st.minFreeMb, 900);
    delete process.env.OCR_GPU_IDLE_SECONDS;
    delete process.env.OCR_GPU_MIN_FREE_MB;
  });

  it('kills the GPU worker after the idle timeout and respawns it on the next job', async () => {
    coverOcr.configureGpuOcr({ idleSeconds: 0.4, minFreeMb: 0 });
    const before = spawnCount();
    const r1 = await coverOcr.runGpuOcr(img);
    assert.match(r1.text, /SHADOW CITY/);
    assert.equal(spawnCount(), before + 1);
    const pid1 = coverOcr.getGpuWorkerState().pid;
    assert.ok(pid1 && alive(pid1), 'worker should be running right after a job');

    // Still alive before the idle period elapses
    await sleep(150);
    assert.equal(coverOcr.getGpuWorkerState().running, true);

    // Killed after idle
    assert.ok(await waitFor(() => !coverOcr.getGpuWorkerState().running), 'worker should stop after idle timeout');
    assert.ok(await waitFor(() => !alive(pid1)), 'worker process should have exited');

    // Next job respawns a fresh worker
    const r2 = await coverOcr.runGpuOcr(img);
    assert.match(r2.text, /SHADOW CITY/);
    assert.equal(spawnCount(), before + 2);
    const pid2 = coverOcr.getGpuWorkerState().pid;
    assert.notEqual(pid2, pid1);
    assert.ok(alive(pid2));
  });

  it('does not drop jobs queued around the idle shutdown (race between idle kill and new job)', async () => {
    coverOcr.configureGpuOcr({ idleSeconds: 0.2, minFreeMb: 0 });
    process.env.FAKE_JOB_MS = '60';
    await coverOcr.runGpuOcr(img);
    // Fire jobs right as the idle timer expires, repeatedly, including while the worker is stopping.
    const results = [];
    for (let round = 0; round < 6; round++) {
      await sleep(200 + (round % 3) * 40);
      const batch = [coverOcr.runGpuOcr(img), coverOcr.runGpuOcr(img), coverOcr.runGpuOcr(img)];
      const out = await Promise.all(batch);
      results.push(...out);
    }
    assert.equal(results.length, 18);
    for (const r of results) assert.match(r.text, /SHADOW CITY/);
    delete process.env.FAKE_JOB_MS;
  });

  it('a burst of jobs keeps one worker and the worker is not killed while jobs are pending', async () => {
    coverOcr.configureGpuOcr({ idleSeconds: 0.1, minFreeMb: 0 });
    process.env.FAKE_JOB_MS = '80';
    const before = spawnCount();
    const jobs = Array.from({ length: 8 }, () => coverOcr.runGpuOcr(img));
    await sleep(300); // longer than idle timeout, but jobs still pending
    assert.equal(coverOcr.getGpuWorkerState().running, true);
    const out = await Promise.all(jobs);
    assert.equal(out.length, 8);
    assert.equal(spawnCount(), before + (before === spawnCount() ? 0 : 1) >= before ? spawnCount() : 0);
    assert.ok(spawnCount() - before <= 1, 'burst should use a single worker');
    delete process.env.FAKE_JOB_MS;
  });

  it('falls back to CPU OCR when free GPU memory is below the threshold', async () => {
    coverOcr.configureGpuOcr({ idleSeconds: 0.2, minFreeMb: 1500 });
    // Make sure no worker is running
    assert.ok(await waitFor(() => !coverOcr.getGpuWorkerState().running));
    process.env.OCR_GPU_FREE_MB_OVERRIDE = '300';
    const before = spawnCount();
    const res = await coverOcr.scanCoverBuffer(fs.readFileSync(path.join(__dirname, '..', 'public', 'logo.png')), 'image/png', { engine: 'gpu' });
    assert.equal(res.engineUsed, 'cpu-busy-fallback');
    assert.equal(spawnCount(), before, 'GPU worker must not be started when the card is busy');
    assert.equal(coverOcr.getGpuWorkerState().running, false);
    delete process.env.OCR_GPU_FREE_MB_OVERRIDE;
  });

  it('falls back to CPU OCR when the worker itself reports the GPU is busy', async () => {
    coverOcr.configureGpuOcr({ idleSeconds: 0.2, minFreeMb: 1500 });
    assert.ok(await waitFor(() => !coverOcr.getGpuWorkerState().running));
    process.env.OCR_GPU_FREE_MB_OVERRIDE = '4000'; // node-side check passes
    process.env.FAKE_WORKER_BUSY = '1';            // worker-side check refuses
    const res = await coverOcr.scanCoverBuffer(fs.readFileSync(path.join(__dirname, '..', 'public', 'logo.png')), 'image/png', { engine: 'gpu' });
    assert.equal(res.engineUsed, 'cpu-busy-fallback');
    assert.ok(await waitFor(() => !coverOcr.getGpuWorkerState().running), 'busy worker should not linger');
    delete process.env.FAKE_WORKER_BUSY;
    delete process.env.OCR_GPU_FREE_MB_OVERRIDE;
  });

  it('uses the GPU worker when enough GPU memory is free', async () => {
    coverOcr.configureGpuOcr({ idleSeconds: 0.3, minFreeMb: 1500 });
    process.env.OCR_GPU_FREE_MB_OVERRIDE = '4500';
    const res = await coverOcr.scanCoverBuffer(fs.readFileSync(path.join(__dirname, '..', 'public', 'logo.png')), 'image/png', { engine: 'gpu' });
    assert.equal(res.engineUsed, 'gpu');
    delete process.env.OCR_GPU_FREE_MB_OVERRIDE;
  });

  it('closeWorker (container shutdown) stops the GPU worker', async () => {
    coverOcr.configureGpuOcr({ idleSeconds: 60, minFreeMb: 0 });
    await coverOcr.runGpuOcr(img);
    const pid = coverOcr.getGpuWorkerState().pid;
    assert.ok(pid && alive(pid));
    coverOcr.closeWorker();
    assert.ok(await waitFor(() => !alive(pid)), 'worker should exit on shutdown');
  });
});
