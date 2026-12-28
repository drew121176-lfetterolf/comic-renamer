#!/usr/bin/env python3
"""GPU/CPU AI Cover OCR helper using EasyOCR (CUDA on NVIDIA Pascal sm_61+ with CPU fallback).

Modes:
  python3 gpu_ocr.py --check         Check EasyOCR + PyTorch CUDA availability.
  python3 gpu_ocr.py --worker        Persistent stdin/stdout JSON-lines worker (loads model once).
  python3 gpu_ocr.py <image_path>    Single-shot OCR on one image.
"""
import json
import os
import sys

MODEL_DIR = os.environ.get("EASYOCR_MODULE_PATH", "/config/ocr-models")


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


def run_worker(force_cpu=False):
    try:
        reader, using_gpu, device_name = build_reader(force_cpu=force_cpu)
    except Exception as exc:
        sys.stdout.write(json.dumps({"ready": False, "error": str(exc)}) + "\n")
        sys.stdout.flush()
        sys.exit(1)

    sys.stdout.write(json.dumps({
        "ready": True,
        "gpu": using_gpu,
        "device": device_name or ("CUDA" if using_gpu else "CPU"),
    }) + "\n")
    sys.stdout.flush()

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
            sys.stdout.write(json.dumps({
                "ok": True,
                "text": "\n".join(lines),
                "lines": lines,
                "gpu": using_gpu,
            }) + "\n")
        except Exception as exc:
            sys.stdout.write(json.dumps({"ok": False, "error": str(exc)}) + "\n")
        sys.stdout.flush()


def main():
    args = sys.argv[1:]
    if "--check" in args:
        sys.stdout.write(json.dumps(check_env()) + "\n")
        sys.stdout.flush()
        return
    force_cpu = "--cpu" in args
    if "--worker" in args:
        run_worker(force_cpu=force_cpu)
        return
    img_args = [a for a in args if not a.startswith("--")]
    if not img_args:
        sys.stdout.write(json.dumps({"ok": False, "error": "Usage: gpu_ocr.py [--check|--worker|<image_path>]"}) + "\n")
        sys.exit(2)
    try:
        reader, using_gpu, _ = build_reader(force_cpu=force_cpu)
        lines = ocr_image(reader, img_args[0])
        sys.stdout.write(json.dumps({
            "ok": True,
            "text": "\n".join(lines),
            "lines": lines,
            "gpu": using_gpu,
        }) + "\n")
    except Exception as exc:
        sys.stdout.write(json.dumps({"ok": False, "error": str(exc)}) + "\n")
        sys.exit(1)


if __name__ == "__main__":
    main()
