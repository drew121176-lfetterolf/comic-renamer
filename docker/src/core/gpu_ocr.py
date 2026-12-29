#!/usr/bin/env python3
"""GPU/CPU AI Cover OCR helper using EasyOCR (CUDA on NVIDIA Pascal sm_61+ with CPU fallback).

Modes:
  python3 gpu_ocr.py --check         Check EasyOCR + PyTorch CUDA availability.
  python3 gpu_ocr.py --worker        Persistent stdin/stdout JSON-lines worker (loads model once).
  python3 gpu_ocr.py <image_path>    Single-shot OCR on one image.

v1.3.2 GPU memory hygiene:
  * Checks free VRAM before loading the model on the GPU; if the card is busy
    (free < OCR_GPU_MIN_FREE_MB, default 1500 MiB) the worker reports
    {"ready": false, "busy": true} so Node falls back to CPU OCR for that job.
  * Caps this process to OCR_GPU_MEMORY_FRACTION (default 0.5) of total VRAM.
  * Calls torch.cuda.empty_cache() after every job and releases everything on exit.
"""
import json
import os
import signal
import sys

MODEL_DIR = os.environ.get("EASYOCR_MODULE_PATH", "/config/ocr-models")

# Reduce allocator fragmentation (supported by PyTorch 2.x CUDA caching allocator).
if not os.environ.get("PYTORCH_CUDA_ALLOC_CONF"):
    os.environ["PYTORCH_CUDA_ALLOC_CONF"] = "expandable_segments:True"


def _env_float(name, default):
    try:
        v = float(os.environ.get(name, ""))
        return v
    except Exception:
        return default


def min_free_mb():
    v = _env_float("OCR_GPU_MIN_FREE_MB", 1500.0)
    return v if v >= 0 else 1500.0


def memory_fraction():
    v = _env_float("OCR_GPU_MEMORY_FRACTION", 0.5)
    return v if 0 < v <= 1 else 0.5


def gpu_memory_mb():
    """Return (free_mb, total_mb) or (None, None) if it cannot be determined."""
    try:
        import torch
        if not torch.cuda.is_available():
            return None, None
        free_b, total_b = torch.cuda.mem_get_info(0)
        return free_b / (1024.0 * 1024.0), total_b / (1024.0 * 1024.0)
    except Exception:
        return None, None


def free_cuda_cache():
    try:
        import torch
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    except Exception:
        pass


def release_all(reader=None):
    try:
        if reader is not None:
            del reader
    except Exception:
        pass
    try:
        import gc
        gc.collect()
    except Exception:
        pass
    try:
        import torch
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
            try:
                torch.cuda.ipc_collect()
            except Exception:
                pass
    except Exception:
        pass


class _Terminated(SystemExit):
    pass


def _on_term(signum, frame):
    raise _Terminated(0)


def check_env():
    info = {
        "easyocrAvailable": False,
        "torchAvailable": False,
        "cudaAvailable": False,
        "deviceName": "",
        "modelDir": MODEL_DIR,
    }
    try:
        import torch
        info["torchAvailable"] = True
        info["cudaAvailable"] = bool(torch.cuda.is_available())
        if info["cudaAvailable"]:
            try:
                info["deviceName"] = str(torch.cuda.get_device_name(0))
            except Exception:
                info["deviceName"] = "CUDA GPU"
            free_mb, total_mb = gpu_memory_mb()
            if free_mb is not None:
                info["freeVramMb"] = int(free_mb)
                info["totalVramMb"] = int(total_mb)
    except Exception:
        pass
    try:
        import easyocr  # noqa: F401
        info["easyocrAvailable"] = True
    except Exception:
        pass
    return info


def build_reader(force_cpu=False):
    os.makedirs(MODEL_DIR, exist_ok=True)
    import torch
    import easyocr

    want_gpu = (not force_cpu) and bool(torch.cuda.is_available())
    device_name = ""
    if want_gpu:
        try:
            device_name = str(torch.cuda.get_device_name(0))
        except Exception:
            device_name = "CUDA GPU"
        try:
            torch.cuda.set_per_process_memory_fraction(memory_fraction(), 0)
        except Exception:
            pass
    try:
        reader = easyocr.Reader(
            ["en"],
            gpu=want_gpu,
            model_storage_directory=MODEL_DIR,
            download_enabled=True,
            verbose=False,
        )
        return reader, want_gpu, device_name
    except Exception:
        if want_gpu:
            free_cuda_cache()
            reader = easyocr.Reader(
                ["en"],
                gpu=False,
                model_storage_directory=MODEL_DIR,
                download_enabled=True,
                verbose=False,
            )
            return reader, False, "CPU fallback"
        raise


def ocr_image(reader, image_path):
    results = reader.readtext(image_path, detail=1, paragraph=False)
    lines = []
    for item in results:
        if len(item) >= 2:
            txt = str(item[1] or "").strip()
            conf = float(item[2]) if len(item) >= 3 else 1.0
            if txt and conf >= 0.2:
                lines.append(txt)
    return lines


def emit(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()


def run_worker(force_cpu=False):
    signal.signal(signal.SIGTERM, _on_term)
    signal.signal(signal.SIGINT, _on_term)
    reader = None
    try:
        if not force_cpu:
            free_mb, total_mb = gpu_memory_mb()
            need = min_free_mb()
            if free_mb is not None and need > 0 and free_mb < need:
                emit({
                    "ready": False,
                    "busy": True,
                    "freeMb": int(free_mb),
                    "requiredMb": int(need),
                    "error": "GPU busy: %d MiB free, need %d MiB" % (int(free_mb), int(need)),
                })
                return
        try:
            reader, using_gpu, device_name = build_reader(force_cpu=force_cpu)
        except Exception as exc:
            emit({"ready": False, "error": str(exc)})
            sys.exit(1)

        emit({
            "ready": True,
            "gpu": using_gpu,
            "device": device_name or ("CUDA" if using_gpu else "CPU"),
        })

        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            try:
                req = json.loads(line)
                if req.get("cmd") == "quit":
                    break
                img_path = req.get("path", "")
                if not img_path or not os.path.exists(img_path):
                    raise FileNotFoundError(f"Image not found: {img_path}")
                lines = ocr_image(reader, img_path)
                emit({
                    "ok": True,
                    "text": "\n".join(lines),
                    "lines": lines,
                    "gpu": using_gpu,
                })
            except _Terminated:
                raise
            except Exception as exc:
                emit({"ok": False, "error": str(exc)})
            finally:
                free_cuda_cache()
    except _Terminated:
        pass
    finally:
        release_all(reader)


def main():
    args = sys.argv[1:]
    if "--check" in args:
        emit(check_env())
        return
    force_cpu = "--cpu" in args
    if "--worker" in args:
        run_worker(force_cpu=force_cpu)
        return
    img_args = [a for a in args if not a.startswith("--")]
    if not img_args:
        emit({"ok": False, "error": "Usage: gpu_ocr.py [--check|--worker|<image_path>]"})
        sys.exit(2)
    reader = None
    try:
        if not force_cpu:
            free_mb, _ = gpu_memory_mb()
            need = min_free_mb()
            if free_mb is not None and need > 0 and free_mb < need:
                force_cpu = True
        reader, using_gpu, _ = build_reader(force_cpu=force_cpu)
        lines = ocr_image(reader, img_args[0])
        emit({
            "ok": True,
            "text": "\n".join(lines),
            "lines": lines,
            "gpu": using_gpu,
        })
    except Exception as exc:
        emit({"ok": False, "error": str(exc)})
        sys.exit(1)
    finally:
        release_all(reader)


if __name__ == "__main__":
    main()
