#!/bin/bash
# Copyright (c) 2026 Hachly Limited and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# Additional terms: see LICENSE-EXCEPTION.md and NOTICE
set -euo pipefail
label=${1:?label}
shift
case "$label" in *[!A-Za-z0-9_-]*) echo "bad label $label"; exit 2 ;; esac
out=$HOME/ps/load/$label
rm -rf "$out"
mkdir -p "$out"
cd "$(dirname "$0")/../.."
[ -d "$HOME/ps/bin" ] && export PATH="$HOME/ps/bin:$PATH"
set -a
[ -f .env.worktree ] && . ./.env.worktree
set +a
export MADOS_ON_TEST_MACHINE=1 MADOS_REMOTE=0
cd tests
PLATFORM_OUT=$out setsid nohup flock /var/lib/mados/locks/load-platform.lock \
  node_modules/.bin/vitest run scale/platform.test.ts "$@" > "$out/vitest.out" 2>&1 < /dev/null &
echo "started; output in $out"
