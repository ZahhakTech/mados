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
cd "$(dirname "$0")/.."
ENGINE_LOAD_OUT=$out setsid nohup flock /var/lib/mados/locks/load-engine.lock \
  node_modules/.bin/vitest run scale/engine.test.ts "$@" > "$out/vitest.out" 2>&1 < /dev/null &
echo "started; output in $out"
