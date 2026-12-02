# AGENTS.md

- `scripts/` is written by a sync from the upstream repo and replaced whole on every sync. Do not edit it here; a change made here is lost on the next sync.
- Files of this repo only: `README.md`, `AGENTS.md`, `LICENSE`, `.gitignore`, `.github/`.
- CI (`.github/workflows/ci.yml`) checks the syntax of every `.mjs` and `.sh` file and fails on anything that looks like a key, a home folder path or a private address.
- Nothing personal or private goes in: no names, emails, hosts, keys, tokens or internal links. The sync scans for these and refuses to commit when it finds one.
