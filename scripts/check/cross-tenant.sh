#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# Cross-tenant isolation gate (T007, constitution IX) — zero-leakage DoD.
# Runs the A/B isolation suite + the fail-closed guard (FR-004).
#
# Requires better-sqlite3 native bindings → runs inside the Docker image (research.md
# R11). On the Windows worktree it fails with a better-sqlite3 load error — that is
# expected; the container/CI is the authoritative runner. CI calls `npm run
# test:cross-tenant`; this script exists so the gate rubric has a single command.
# ─────────────────────────────────────────────────────────────────────────────
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

npm run test:cross-tenant
echo "cross-tenant gate: PASS"