// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Worker } from 'node:worker_threads';
import type { PrintJob } from './print.ts';
import type { TranscriptJob } from './transcript.ts';
import type { WebPage } from './web.ts';

export type SandboxJob = { kind: 'pdf'; print: PrintJob } | { kind: 'transcript'; transcript: TranscriptJob } | { kind: 'site'; page: WebPage };

export interface SandboxLimits {
  timeMs: number;
  memoryMb: number;
  outputBytes: number;
}

export const DEFAULT_LIMITS: SandboxLimits = { timeMs: 30_000, memoryMb: 512, outputBytes: 50 * 1024 * 1024 };

export class SandboxRefusal extends Error {}

export interface RenderSandbox {
  readonly limits: SandboxLimits;
  pdf(job: PrintJob, owner?: string): Promise<{ bytes: Buffer; pages: number; imagesLeftOut: boolean }>;
  transcript(job: TranscriptJob, owner?: string): Promise<{ bytes: Buffer; pages: number }>;
  site(page: WebPage, owner?: string): Promise<{ html: string }>;
  close(): Promise<void>;
}

interface Slot {
  worker: Worker;
  ready: Promise<void>;
  busy: boolean;
}

interface Pending {
  job: SandboxJob;
  owner: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

const WORKER = new URL('./sandbox-worker.ts', import.meta.url);

export function createSandbox(options: { size?: number; perOwner?: number; limits?: Partial<SandboxLimits> } = {}): RenderSandbox {
  const limits = { ...DEFAULT_LIMITS, ...options.limits };
  const size = Math.max(1, options.size ?? 4);
  const perOwner = Math.max(1, Math.min(size, options.perOwner ?? Math.floor(size / 2)));
  const slots: Slot[] = [];
  const queue = new Map<string, Pending[]>();
  const running = new Map<string, number>();
  let ids = 0;
  let closed = false;

  const start = (): Slot => {
    const worker = new Worker(WORKER, {
      env: {},
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: limits.memoryMb, maxYoungGenerationSizeMb: 32, codeRangeSizeMb: 64 },
    });
    worker.unref();
    const ready = new Promise<void>((resolve, reject) => {
      const onMessage = (message: { ready?: boolean }) => {
        if (message.ready) {
          worker.off('message', onMessage);
          worker.off('error', reject);
          resolve();
        }
      };
      worker.on('message', onMessage);
      worker.once('error', reject);
    });
    const slot: Slot = { worker, ready, busy: false };
    slots.push(slot);
    return slot;
  };

  const retire = (slot: Slot) => {
    const at = slots.indexOf(slot);
    if (at !== -1) slots.splice(at, 1);
    void slot.worker.terminate();
  };

  const runOn = (slot: Slot, pending: Pending) => {
    slot.busy = true;
    running.set(pending.owner, (running.get(pending.owner) ?? 0) + 1);
    const id = ++ids;
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      slot.worker.off('message', onMessage);
      slot.worker.off('error', onError);
      slot.worker.off('exit', onExit);
      fn();
      slot.busy = false;
      const left = (running.get(pending.owner) ?? 1) - 1;
      if (left > 0) running.set(pending.owner, left);
      else running.delete(pending.owner);
      next();
    };
    const onMessage = (message: { id?: number; ok?: boolean; result?: unknown; refused?: boolean; message?: string }) => {
      if (message.id !== id) return;
      finish(() => {
        if (message.ok) {
          const size = JSON.stringify(message.result ?? null).length;
          if (size > limits.outputBytes) pending.reject(new SandboxRefusal(`The render passed the output limit of ${Math.round(limits.outputBytes / 1024 / 1024)} MB.`));
          else pending.resolve(message.result);
        } else if (message.refused) pending.reject(new SandboxRefusal(message.message ?? 'The render was refused.'));
        else pending.reject(new Error(`The render failed: ${message.message ?? 'unknown error'}`));
      });
    };
    const onError = (error: Error) =>
      finish(() => {
        retire(slot);
        const memory = (error as { code?: string }).code === 'ERR_WORKER_OUT_OF_MEMORY';
        pending.reject(memory ? new SandboxRefusal(`The render passed the memory limit of ${limits.memoryMb} MB.`) : error);
      });
    const onExit = () =>
      finish(() => {
        retire(slot);
        pending.reject(new Error('The render sandbox stopped before the render finished.'));
      });
    const timer = setTimeout(
      () =>
        finish(() => {
          retire(slot);
          pending.reject(new SandboxRefusal(`The render passed the time limit of ${Math.round(limits.timeMs / 1000)} seconds.`));
        }),
      limits.timeMs,
    );
    slot.worker.on('message', onMessage);
    slot.worker.once('error', onError);
    slot.worker.once('exit', onExit);
    slot.ready.then(
      () => slot.worker.postMessage({ id, job: pending.job }),
      (error: unknown) =>
        finish(() => {
          retire(slot);
          pending.reject(error instanceof Error ? error : new Error(String(error)));
        }),
    );
  };

  const take = (): Pending | undefined => {
    for (const [owner, waiting] of queue) {
      if ((running.get(owner) ?? 0) >= perOwner) continue;
      const pending = waiting.shift();
      queue.delete(owner);
      if (waiting.length > 0) queue.set(owner, waiting);
      return pending;
    }
    return undefined;
  };

  const next = () => {
    for (;;) {
      if (!slots.some((s) => !s.busy) && slots.length >= size) return;
      const pending = take();
      if (!pending) return;
      const free = slots.find((s) => !s.busy) ?? start();
      runOn(free, pending);
    }
  };

  const submit = (job: SandboxJob, owner: string): Promise<unknown> => {
    if (closed) return Promise.reject(new Error('The render sandbox is closed.'));
    return new Promise((resolve, reject) => {
      const waiting = queue.get(owner) ?? [];
      waiting.push({ job, owner, resolve, reject });
      queue.set(owner, waiting);
      next();
    });
  };

  return {
    limits,
    async pdf(print, owner = '') {
      const out = (await submit({ kind: 'pdf', print }, owner)) as { pdf: string; pages: number; imagesLeftOut?: boolean };
      return { bytes: Buffer.from(out.pdf, 'base64'), pages: out.pages, imagesLeftOut: out.imagesLeftOut === true };
    },
    async transcript(transcript, owner = '') {
      const out = (await submit({ kind: 'transcript', transcript }, owner)) as { pdf: string; pages: number };
      return { bytes: Buffer.from(out.pdf, 'base64'), pages: out.pages };
    },
    async site(page, owner = '') {
      return (await submit({ kind: 'site', page }, owner)) as { html: string };
    },
    async close() {
      closed = true;
      for (const pending of [...queue.values()].flat()) pending.reject(new Error('The render sandbox is closed.'));
      queue.clear();
      await Promise.all(slots.splice(0).map((slot) => slot.worker.terminate()));
    },
  };
}

let shared: RenderSandbox | null = null;

export function sharedSandbox(): RenderSandbox {
  shared ??= createSandbox();
  return shared;
}
