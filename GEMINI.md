---
description: Repository contribution and safety workflow for Dasfolio
---

# Dasfolio Repository Workflow Rules

## 1. Single-Commit Policy (Pre-Release Phase)
- Until the first official GitHub Release (e.g. `v0.1.0` / `v1.0.0`) is published, keep all repository history consolidated into the **single initial commit** (`git commit --amend --no-edit` + `git push --force-with-lease origin main`).
- Once the first official release is published, transition to dedicated feature branches (`feat/<name>`, `fix/<name>`) and normal incremental commits without rewriting published history.
- Always run all backend tests (`backend/.venv/bin/pytest -v backend/tests`), frontend unit tests (`cd frontend && npm test`), and frontend build (`cd frontend && npm run build`) before committing.

## 2. Zero Personal Information Policy
- Never commit personal usernames, absolute home paths, private drive names, real photos, credentials, API keys, or local SQLite databases.
- Always use defaults (`~`, dynamic home directory resolution) or clean synthetic example values (e.g. `/Volumes/PhotoDAS/Photos`, `config.example.json`) across source code, scripts, docs, and screenshots.
