# Comic Renamer for Windows 1.1.6

Renames .cbz, .cbr, .cb7, .cbt, .pdf and .epub comic books using embedded metadata, filenames and optional online lookups.

Default format:

    {series} - {issue} ({publisher}) - {date}
    Batman - 001 (DC Comics) - 2016-06-15.cbz

## Install or run portable
**Comic-Renamer-1.1.6.exe** is a single 64-bit Windows executable.

- **Run Portable** uses the app without installing it.
- **Install to Windows** copies the app to %LocalAppData%\Programs\Comic Renamer, creates Start Menu and Desktop shortcuts, and registers an uninstaller. You can uninstall from Settings or Windows Installed apps. Uninstalling keeps your comic files and saved settings.

Both choices are available from the first-run banner and Settings.

The executable is not code-signed. If Windows SmartScreen appears, choose **More info**, then **Run anyway**.

## Use
1. Choose a folder, enter a local or UNC network path (for example, the path to a shared Comics folder), add individual files, or drag files and folders into the window.
2. Review the dry-run preview. Nothing changes until you select **Rename Selected** and confirm.
3. Use **Edit** to search online or correct metadata. **Batch Fix Match** searches online for a series and applies the chosen publisher and/or series to all selected comics, preserving each issue number and date. With a Comic Vine API key, you can optionally re-fetch each issue's original date from the chosen series. Publisher quick-picks are also available for manual corrections.
4. Use **Look Up Online** to fill metadata for selected comics.
5. Use **Reveal** to show a comic in File Explorer. **Undo Last Batch** restores the previous names. Undo history persists between launches.

Existing files and duplicate destination names are never overwritten.

**Remove Renamed**, below the preview table, removes already-renamed comics from this list only. Files stay on disk, and Undo Last Batch can still restore them.

## Selection tabs
Selection and batch actions apply only to the active status tab: **Ready to rename**, **Missing metadata**, **Conflicts**, or **Unchanged**. Switching tabs preserves selections. **All comics** selects and acts on comics across every status.

## Conflicts and duplicates
In **Conflicts**, click anywhere on a comic card outside its action buttons to select or deselect it. **Delete Selected** removes the selected duplicates while always keeping at least one copy in each group. **Keep Both (Selected)** gives every copy in the selected groups a unique filename.

Selecting, deleting, or resolving comics keeps your place in the list. The Conflicts batch toolbar stays pinned at the top while you scroll.

Deleted duplicates go to the Windows Recycle Bin. If the Recycle Bin is unavailable, such as on a mapped network drive or UNC share, the files are moved to a recoverable **_Deleted_Duplicates** folder beside the original files. Folder scans skip this folder.

## Metadata and settings
Publishers saved through **Edit**, **Fix Match**, or **Batch Fix Match** are remembered for that series on future scans. ComicInfo.xml publisher data takes priority. Clear these remembered mappings in Settings.

When a CBZ has no ComicInfo.xml, Comic Renamer reads ComicBookInfo metadata from the ZIP comment. If the publisher is still unknown, it checks the parent and grandparent folders for a known comic publisher.
Embedded ComicInfo.xml is read directly from CBZ files without external tools. CBR and CB7 files use an installed 7-Zip, UnRAR or compatible archive tool; otherwise the app falls back to the filename. CBT and EPUB metadata are also read directly.

Settings let you edit the filename template, choose issue padding, switch between full dates and years, and enter a free Comic Vine API key from https://comicvine.gamespot.com/api/. Comic Vine can supply the store release date or cover date. Online lookups group comics by series and use the folder's issue range to choose the right volume.

If Comic Vine is missing information or reaches its rate limit, Comic Renamer checks Grand Comics Database, Metron, Wikipedia, and Open Library. Metron requires an optional username and password or API token, which can be entered in Settings.

**Save lookup cache to disk** is enabled by default. Settings shows the cache file size and provides **Clear Cache**. Disable this option to keep lookup results in memory only.

**Write ComicInfo.xml on rename** is disabled by default. Enable it to save metadata inside CBZ archives when renaming. Other formats are only renamed. Undo Last Batch restores filenames but does not remove embedded metadata.

Settings, saved metadata corrections and undo history are stored in the Windows user profile under AppData\Roaming\Comic Renamer\data. The API key is stored locally.

## Build and test
    npm install
    npm test
    bash test/run-e2e.sh
    bash test/run-batch-e2e.sh
    bash test/run-dual-e2e.sh
    bash test/run-tabs-e2e.sh
    bash test/run-v113-e2e.sh
    bash test/run-v114-e2e.sh
    bash test/run-v115-e2e.sh
    bash test/run-v116-e2e.sh
    npm run build:win

The Windows build uses the same Electron and electron-builder setup as the previous renamer apps. On Linux, Wine is used to edit the executable resources.
