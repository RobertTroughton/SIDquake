# HVSC archive

Drop the High Voltage SID Collection archive here as a single `.7z` (or `.zip`)
whose top-level folder is `C64Music/`. This archive **is** committed (the raw
~61k `.sid` files are not); the build extracts it into `public/HVSC/`.

## Git LFS

The archive is stored via **Git LFS** (`hvsc-data/*.7z` and `*.zip`, see
`.gitattributes`). It is ~86 MB, and GitHub rejects any single file over 100 MB
pushed through normal Git — so without LFS, one HVSC update from now the push
would simply be refused.

- **Cloning:** you need git-lfs installed (`git lfs install`); the archive
  arrives with the clone. If you already cloned without it, `git lfs pull`
  fetches the real file over the pointer.
- **On Netlify:** LFS objects are *not* fetched by default. The site needs
  `GIT_LFS_ENABLED = true` and `GIT_LFS_FETCH_INCLUDE = *.7z` set in
  **Site settings → Environment variables** (these govern the clone, so setting
  them in `netlify.toml` is too late to take effect).
- If either is missing, `scripts/extract-hvsc.js` detects the pointer file and
  fails the build with that instruction rather than deploying a site whose HVSC
  browser has nothing behind it.

A version-suffixed name like `C64Music-86.7z` keeps it obvious which update is
shipped, but the filename is not load-bearing: `scripts/extract-hvsc.js` picks
up any `.7z`/`.zip` here, and the authoritative version number lives in
`public/hvsc-index.json` (`--version` at index-build time), which drives the
"HVSC #NN" badge in the browser.

## Workflow after an HVSC update

```
# 1. Replace the archive in this folder with the complete HVSC .7z, minus the
#    disk images, readme.1st and update/ (update.exe) in its C64Music/ root:
#    everything in the archive is published under /HVSC/.
7z d C64Music.7z "C64Music/*.d64" "C64Music/*.d71" "C64Music/*.d81" "C64Music/*.dfi" C64Music/readme.1st C64Music/update
# 2. Delete any existing public/HVSC/ (extraction overwrites but never removes,
#    so tunes HVSC moved or dropped would stay in the index), then unpack:
npm run extract-hvsc -- --force        # -> public/HVSC/C64Music/... (gitignored)
# 3. Rebuild the search index (reads public/HVSC + DOCUMENTS/STIL.txt):
npm run build-hvsc-index -- --version 86   # -> public/hvsc-index.json
# 4. Commit the new archive + public/hvsc-index.json.
```

The `--version` number is recorded in the index and shown as an "HVSC #NN"
badge in the browser (so both you and visitors can see the mirror is current).
If you omit `--version`, the builder tries to read it from
`DOCUMENTS/HVSC.txt`, but passing it explicitly is the reliable option.

On Netlify, `scripts/extract-hvsc.js` runs during the build (see `netlify.toml`)
to unpack this archive into the publish directory, so the raw SIDs are served
from `/HVSC/...`.
