#!/bin/sh
# Copyright (c) 2026 Hachly Limited and contributors
# SPDX-License-Identifier: AGPL-3.0-only
set -eu
found=$(find "${1:-.}" -path '*/node_modules' -prune -o -type f \( \
  \( -name '.env' -o -name '.env.*' \) ! -name '.env.example' \
  -o -name 'gha-creds-*.json' -o -name '*.pem' -o -name '*.key' -o -name '*.p12' \
  -o -name '*-credentials.json' -o -name 'service-account*.json' \) -print)
if [ -n "$found" ]; then
  echo "the build context holds credential files; list them in infra/docker/app.Dockerfile.dockerignore or remove them:" >&2
  echo "$found" >&2
  exit 1
fi
