import sys, os, json, time, signal
signal.signal(signal.SIGTERM, lambda *a: sys.exit(0))
open(os.environ["FAKE_SPAWN_LOG"], "a").write(str(os.getpid()) + "\n")
if os.environ.get("FAKE_WORKER_BUSY") == "1":
    sys.stdout.write(json.dumps({"ready": False, "busy": True, "freeMb": 100, "error": "GPU busy: 100 MiB free"}) + "\n"); sys.stdout.flush(); sys.exit(0)
sys.stdout.write(json.dumps({"ready": True, "gpu": True, "device": "Fake GPU"}) + "\n"); sys.stdout.flush()
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    req = json.loads(line)
    if req.get("cmd") == "quit":
        break
    time.sleep(float(os.environ.get("FAKE_JOB_MS", "20")) / 1000.0)
    sys.stdout.write(json.dumps({"ok": True, "text": "SHADOW CITY " + os.path.basename(req.get("path", "")), "lines": [], "gpu": True}) + "\n"); sys.stdout.flush()
