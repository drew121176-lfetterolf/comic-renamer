#!/usr/bin/env python3
"""Persistent JSON-lines worker computing 64-bit dHash (9x8 grayscale gradient) + dimensions."""
import base64
import io
import json
import sys

try:
    from PIL import Image
except Exception as exc:
    sys.stdout.write(json.dumps({"ready": False, "error": f"PIL unavailable: {exc}"}) + "\n")
    sys.stdout.flush()
    sys.exit(1)

RESAMPLE = getattr(getattr(Image, "Resampling", Image), "LANCZOS", Image.BICUBIC)


def compute_dhash(img):
    width, height = img.size
    gray = img.convert("L").resize((9, 8), RESAMPLE)
    pixels = list(gray.getdata())
    bits = 0
    for row in range(8):
        offset = row * 9
        for col in range(8):
            bits = (bits << 1) | (1 if pixels[offset + col] > pixels[offset + col + 1] else 0)
    return f"{bits:016x}", int(width), int(height)


def main():
    sys.stdout.write(json.dumps({"ready": True}) + "\n")
    sys.stdout.flush()
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
            if req.get("cmd") == "quit":
                break
            if "path" in req and req["path"]:
                with Image.open(req["path"]) as im:
                    h, w, ht = compute_dhash(im)
            elif "b64" in req and req["b64"]:
                raw = base64.b64decode(req["b64"])
                with Image.open(io.BytesIO(raw)) as im:
                    h, w, ht = compute_dhash(im)
            else:
                raise ValueError("Missing path or b64")
            sys.stdout.write(json.dumps({"ok": True, "hash": h, "width": w, "height": ht}) + "\n")
        except Exception as exc:
            sys.stdout.write(json.dumps({"ok": False, "error": str(exc)}) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
