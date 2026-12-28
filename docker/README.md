# Comic Renamer — Unraid Docker

Run Comic Renamer directly on your Unraid server so you can manage your comics from any browser on your home network **and** connect from the **Comic Renamer Android app** (Remote Mode).

## Super-Simple Unraid Install Guide

1. Open your **Unraid web page** in your browser.
2. Click the **Docker** tab at the top.
3. Scroll to the bottom and click **Add Container**.
4. Fill in these boxes (leave everything else alone):
   - **Name:** `comic-renamer`
   - **Repository:** `ghcr.io/drew121176-lfetterolf/comic-renamer:latest`
   - **WebUI:** `http://[IP]:[PORT:8787]/`
5. Click **Add another Path, Port, Variable, Label or Device** three times to add:
   - **Port:**
     - Config Type: `Port`
     - Name: `Web UI`
     - Container Port: `8787`
     - Host Port: `8787`
   - **Comics Folder:**
     - Config Type: `Path`
     - Name: `Comics`
     - Container Path: `/comics`
     - Host Path: `/mnt/user/Comics` *(pick your Comics share)*
     - Access Mode: `Read/Write`
   - **AppData Folder:**
     - Config Type: `Path`
     - Name: `Config`
     - Container Path: `/config`
     - Host Path: `/mnt/user/appdata/comic-renamer`
     - Access Mode: `Read/Write`
6. Click **Apply** at the bottom!
7. Once it starts, click the **comic-renamer** icon on the Docker tab and choose **WebUI** (or open `http://<your-unraid-ip>:8787/`).

## Optional: Local comics.org GCD Database
Drop your `comics.org` SQLite `.db` file into `/mnt/user/appdata/comic-renamer/` (for example `gcd.db`), then open **Settings** in the Web UI and enter `/config/gcd.db`.

## Connecting the Android App
In **Comic Renamer Android v1.2+**, switch to **Remote (Unraid Docker)** mode and enter `http://<your-unraid-ip>:8787`.
