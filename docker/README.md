# Comic Renamer — Unraid Docker

Run Comic Renamer directly on your Unraid server so you can manage your comics from any browser on your home network **and** connect from the **Comic Renamer Android app** (Remote Mode).

## Super-Simple Unraid Install Guide (1-Click Updates from ghcr.io)

1. Open your **Unraid web page** in your browser.
2. Click the **`>_` Terminal** icon in the top-right corner.
3. Paste this one line and press Enter:
   ```bash
   cd /boot/config/plugins/dockerMan/templates-user && curl -fsSLO https://raw.githubusercontent.com/drew121176-lfetterolf/comic-renamer/main/docker/unraid/my-comic-renamer.xml
   ```
4. Go to the **Docker** tab, scroll to the bottom and click **Add Container**.
5. In the **Template** dropdown, pick **Comic-Renamer**.
6. Check the defaults (Web UI host port `7887` → container `8787`, Comics `/mnt/user/Comics`, Config `/mnt/user/appdata/comic-renamer`, `PUID=99`, `PGID=100`).
7. To use your NVIDIA GPU for cover OCR: switch on **Advanced View**, and make sure **Extra Parameters** has your NVIDIA flag (for example `--runtime=nvidia`) just like before.
8. Click **Apply**.
9. Open `http://192.168.50.87:7887`.

Future updates: on the **Docker** tab click **Check for Updates**, then **Update** / **Apply Update** next to Comic-Renamer.

## Optional: Local comics.org GCD Database
Drop your `comics.org` SQLite `.db` file into `/mnt/user/appdata/comic-renamer/` (for example `gcd.db`), then open **Settings** in the Web UI and enter `/config/gcd.db`.

## GPU Cover OCR Memory (v1.3.2)
- The GPU OCR worker now shuts down after **60 seconds** with no GPU cover scans (`OCR_GPU_IDLE_SECONDS`, also in **Settings → Cover Scanning**), which frees the graphics card for Whisper, Ollama, and Plex. It starts again automatically on the next GPU scan.
- If the GPU has less than **1500 MB** free when a GPU scan starts (`OCR_GPU_MIN_FREE_MB`, also in Settings), that cover is scanned on the CPU instead.
- The GPU worker is also stopped when the container stops.

## Connecting the Android App
In **Comic Renamer Android v1.2+**, switch to **Remote (Unraid Docker)** mode and enter `http://192.168.50.87:7887`.

## Changelog

### v1.3.2
- Fixed the GPU OCR worker holding ~4.8 GB of GPU memory while idle, which starved Whisper-asr, Ollama, and Plex.
- GPU OCR worker now exits after an idle period (default 60 s, `OCR_GPU_IDLE_SECONDS` or Settings) and respawns on demand; it is also stopped on container shutdown.
- `gpu_ocr.py` frees the CUDA cache after every job, releases everything on exit, and caps its share of GPU memory (`OCR_GPU_MEMORY_FRACTION`, default 0.5).
- Busy-GPU fallback: if free GPU memory is below the threshold (default 1500 MB, `OCR_GPU_MIN_FREE_MB` or Settings), the cover is scanned on the CPU and the engine used is logged.
- Distributed as `ghcr.io/drew121176-lfetterolf/comic-renamer:latest` for 1-click Unraid updates.

### v1.3.1
- Fixed **Scan Covers (OCR)** error when no rows were selected; resizable, side-pinned main-table cover preview and row zoom button.

### v1.3.0
- CPU/NVIDIA GPU cover OCR, GCD barcode lookup, and Visual Duplicate Detection.
