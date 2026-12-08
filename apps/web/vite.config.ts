// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

/// <reference types="node" />

import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

function worktreePort(name: 'PORT_API' | 'PORT_FAKES'): number | null {
  const fromEnv = process.env[name];
  if (fromEnv) return Number(fromEnv);
  const envFile = fileURLToPath(new URL('../../.env.worktree', import.meta.url));
  const line = existsSync(envFile) ? new RegExp(`^${name}=(\\d+)$`, 'm').exec(readFileSync(envFile, 'utf8')) : null;
  return line?.[1] ? Number(line[1]) : null;
}

const apiPort = worktreePort('PORT_API');
const fakesPort = worktreePort('PORT_FAKES');

export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: {
    target: 'es2024',
    sourcemap: true,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: 'react', test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/, priority: 30 },
            { name: 'router', test: /node_modules[\\/](@tanstack[\\/](react-router|router-core|history|react-store|store)|use-sync-external-store|tiny-invariant|tiny-warning|cookie-es|seroval|seroval-plugins)[\\/]/, priority: 20 },
            { name: 'zod', test: /node_modules[\\/]zod[\\/]|[\\/]shared[\\/]src[\\/]zod-jitless\.ts$/, priority: 25 },
            { name: 'icons', test: /node_modules[\\/]lucide-react[\\/]/, minShareCount: 2, priority: 10 },
          ],
        },
      },
    },
  },
  server: {
    proxy: {
      ...(apiPort ? { '/api': { target: `http://127.0.0.1:${apiPort}`, rewrite: (path: string) => path.replace(/^\/api/, '') } } : {}),
      ...(apiPort ? { '/oauth/': { target: `http://127.0.0.1:${apiPort}` }, '/idps/': { target: `http://127.0.0.1:${apiPort}` } } : {}),
      ...(apiPort ? { '/connection/': { target: `http://127.0.0.1:${apiPort}`, ws: true } } : {}),
      ...(fakesPort ? { '/__dev/sign-in': { target: `http://127.0.0.1:${fakesPort}`, rewrite: (path: string) => path.replace(/^\/__dev\/sign-in/, '') } } : {}),
    },
  },
});
