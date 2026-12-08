// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { parentPort } from 'node:worker_threads';
import type { SandboxJob as Job } from './sandbox.ts';
import net from 'node:net';
import tls from 'node:tls';
import dgram from 'node:dgram';

const refuse = (): never => {
  throw new Error('The render sandbox has no network.');
};
Object.assign(globalThis, { fetch: refuse });
Object.assign(net, { connect: refuse, createConnection: refuse });
Object.assign(net.Socket.prototype, { connect: refuse });
Object.assign(tls, { connect: refuse });
Object.assign(dgram, { createSocket: refuse });

const { createRequire } = await import('node:module');
const require = createRequire(import.meta.url);
const pdfmake = require('pdfmake') as {
  setFonts(fonts: unknown): void;
  setUrlAccessPolicy(policy: (url: string) => boolean): void;
  setLocalAccessPolicy(policy: (path: string) => boolean): void;
  createPdf(definition: Record<string, unknown>): { getBuffer(): Promise<Buffer> };
};
const { definition, pagesAtLeast } = await import('./print.ts');
const { transcriptDefinition } = await import('./transcript.ts');
const { fallbackFonts, signatureFonts } = await import('./fonts.ts');
const { renderWebPage } = await import('./web.ts');

const FONTS = {
  Helvetica: { normal: 'Helvetica', bold: 'Helvetica-Bold', italics: 'Helvetica-Oblique', bolditalics: 'Helvetica-BoldOblique' },
  Times: { normal: 'Times-Roman', bold: 'Times-Bold', italics: 'Times-Italic', bolditalics: 'Times-BoldItalic' },
  Courier: { normal: 'Courier', bold: 'Courier-Bold', italics: 'Courier-Oblique', bolditalics: 'Courier-BoldOblique' },
};
const ROBOTO_DIR = require.resolve('pdfmake/package.json').replace(/package\.json$/, 'fonts/Roboto/');
const ROBOTO = { normal: `${ROBOTO_DIR}Roboto-Regular.ttf`, bold: `${ROBOTO_DIR}Roboto-Medium.ttf`, italics: `${ROBOTO_DIR}Roboto-Italic.ttf`, bolditalics: `${ROBOTO_DIR}Roboto-MediumItalic.ttf` };
const FALLBACKS = Object.fromEntries(fallbackFonts().map((f) => [f.name, { normal: f.file, bold: f.file, italics: f.file, bolditalics: f.file }]));
const HAND = Object.fromEntries(signatureFonts().map((f) => [f.name, { normal: f.file, bold: f.file, italics: f.file, bolditalics: f.file }]));
const STANDARD = new Set([...Object.values(FONTS).flatMap((f) => Object.values(f)), ...Object.values(ROBOTO), ...fallbackFonts().map((f) => f.file), ...signatureFonts().map((f) => f.file)]);
pdfmake.setFonts({ ...FONTS, Roboto: ROBOTO, ...FALLBACKS, ...HAND });
pdfmake.setUrlAccessPolicy(() => false);
pdfmake.setLocalAccessPolicy((path) => STANDARD.has(path));

class Refusal extends Error {}

type Body = Extract<Job, { kind: 'pdf' }>['print']['body'];

function withoutProseImages(node: unknown): unknown {
  if (node === null || typeof node !== 'object') return node;
  const n = node as { type?: unknown; content?: unknown[] };
  return Array.isArray(n.content) ? { ...n, content: n.content.filter((k) => (k as { type?: unknown } | null)?.type !== 'image').map(withoutProseImages) } : n;
}

function withoutImages(body: Body): Body {
  let found = false;
  const walk = (components: Body): Body =>
    components.flatMap((c) => {
      if (c.type === 'image') {
        found = true;
        return [];
      }
      if (c.type === 'prose' && JSON.stringify(c.props['doc'] ?? null).includes('"image"')) {
        found = true;
        return [{ ...c, props: { ...c.props, doc: withoutProseImages(c.props['doc']) }, children: walk(c.children) }];
      }
      return [{ ...c, children: walk(c.children) }];
    });
  const out = walk(body);
  return found ? out : body;
}

async function run(job: Job): Promise<unknown> {
  if (job.kind === 'site') return { html: renderWebPage(job.page) };
  if (job.kind === 'transcript') {
    let count = 1;
    const bytes = await pdfmake.createPdf(transcriptDefinition(job.transcript, (n) => (count = n))).getBuffer();
    if (count > job.transcript.maxPages) throw new Refusal(`The PDF runs to ${count} pages, past the limit of ${job.transcript.maxPages} pages.`);
    return { pdf: bytes.toString('base64'), pages: count };
  }
  const at = pagesAtLeast(job.print.body);
  if (at > job.print.maxPages) throw new Refusal(`The document runs to at least ${at} pages, past the limit of ${job.print.maxPages} pages.`);
  let pages = 1;
  const render = (print: typeof job.print) => pdfmake.createPdf(definition(print, (count) => (pages = count))).getBuffer();
  let bytes: Buffer;
  let imagesLeftOut = false;
  try {
    bytes = await render(job.print);
  } catch (error) {
    const without = withoutImages(job.print.body);
    if (without === job.print.body) throw error;
    bytes = await render({ ...job.print, body: without });
    imagesLeftOut = true;
  }
  if (pages > job.print.maxPages) throw new Refusal(`The document runs to ${pages} pages, past the limit of ${job.print.maxPages} pages.`);
  return { pdf: bytes.toString('base64'), pages, imagesLeftOut };
}

parentPort?.on('message', (message: { id: number; job: Job }) => {
  run(message.job).then(
    (result) => parentPort?.postMessage({ id: message.id, ok: true, result }),
    (error: unknown) =>
      parentPort?.postMessage({ id: message.id, ok: false, refused: error instanceof Refusal, message: error instanceof Error ? error.message : String(error) }),
  );
});
parentPort?.postMessage({ ready: true });
