# Vendored Linux x86_64 Tesseract 5.5.5 Runtime

This directory holds the self-contained Linux x86_64 `tesseract` 5.5.5 binary (`bin/tesseract`) and its non-glibc shared libraries (`lib/`) built from `upstream/` via `scripts/build-tesseract-linux.sh` on Ubuntu 24.04 x86_64.

If `bin/tesseract` is not yet present on a developer clone, run `.github/workflows/build-linux-tesseract.yml` or execute `bash scripts/build-tesseract-linux.sh` on Ubuntu 24.04 x86_64 to populate `bin/` and `lib/`.
