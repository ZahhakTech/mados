// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import sharp from 'sharp';
import type { Document } from './format.ts';
import { PDF_MAX_PAGES, type PrintData, type Signed } from './print.ts';
import type { FilledIn } from './prose.ts';
import type { TranscriptJob } from './transcript.ts';
import { SandboxRefusal, sharedSandbox, type RenderSandbox } from './sandbox.ts';
import { mapProseImages } from './prose.ts';
import { fillBody, str, type Fill, type Filled, type Tokens, type Warning } from './tokens.ts';

export interface FieldValue {
  label: string;
  value: string;
}

export interface PrintOptions {
  title: string;
  savedAt?: string;
  tokens: Tokens;
  fill: Fill;
  data?: PrintData;
  base?: string;
  field?: (path: string) => Promise<FieldValue | null>;
  image?: (src: string) => Promise<string | null>;
  sandbox?: RenderSandbox;
  maxPages?: number;
  owner?: string;
}

const PRINTABLE = /^data:image\/(png|jpe?g);base64,[A-Za-z0-9+/=\s]+$/i;

interface Budget {
  bytes: number;
}

async function imageHeader(bytes: Buffer): Promise<{ decoded: number } | null> {
  try {
    const meta = await sharp(bytes, { limitInputPixels: false, failOn: 'error' }).metadata();
    if ((meta.format !== 'png' && meta.format !== 'jpeg') || !meta.width || !meta.height) return null;
    return { decoded: meta.width * meta.height * Math.max(3, meta.channels ?? 4) };
  } catch {
    return null;
  }
}

async function printImage(src: string, path: string, options: PrintOptions, warnings: Warning[], budget: Budget): Promise<string | null> {
  let bytes: string | null = null;
  if (src.startsWith('data:')) bytes = src;
  else if (/^https?:\/\//i.test(src) && options.image) bytes = await options.image(src);
  const shown = src.startsWith('data:') ? 'an image given in the document' : src;
  if (bytes === null || !PRINTABLE.test(bytes)) {
    warnings.push({
      code: 'image-left-out',
      message: bytes === null ? `The image at ${shown} is not in the media library, so it is left out.` : `The image at ${shown} is not a PNG or JPEG, so it is left out.`,
      path,
    });
    return null;
  }
  const header = await imageHeader(Buffer.from(bytes.slice(bytes.indexOf(',') + 1), 'base64'));
  if (header === null) {
    warnings.push({ code: 'image-left-out', message: `The image at ${shown} is damaged or is not a PNG or JPEG, so it is left out.`, path });
    return null;
  }
  budget.bytes += header.decoded + bytes.length;
  return bytes;
}

async function resolvePrint(body: Filled[], options: PrintOptions, warnings: Warning[], budget: Budget): Promise<Filled[]> {
  const out: Filled[] = [];
  for (const c of body) {
    const children = await resolvePrint(c.children, options, warnings, budget);
    if (c.type === 'field') {
      const path = str(c.props['path']).trim();
      const found = path === '' || !options.field ? null : await options.field(path);
      const label = str(c.props['label']).trim();
      out.push({ ...c, children, props: found === null ? { path } : { path, label: label || found.label, value: found.value } });
      continue;
    }
    if (c.type === 'image') {
      const src = await printImage(str(c.props['src']).trim(), `${c.path}.props.src`, options, warnings, budget);
      if (src !== null) out.push({ ...c, children, props: { ...c.props, src } });
      continue;
    }
    if (c.type === 'prose') {
      const doc = await mapProseImages(c.props['doc'], (src, at) => printImage(src.trim(), `${c.path}.props.doc.${at}`, options, warnings, budget));
      out.push({ ...c, children, props: { ...c.props, doc } });
      continue;
    }
    out.push({ ...c, children });
  }
  return out;
}

async function resolveFilledIn(data: PrintData, warnings: Warning[], budget: Budget): Promise<PrintData> {
  const fields = data.fields;
  if (fields === undefined) return data;
  const out: Record<string, FilledIn> = {};
  for (const [id, done] of Object.entries(fields)) {
    if (done.image === undefined) {
      out[id] = done;
      continue;
    }
    const header = PRINTABLE.test(done.image) ? await imageHeader(Buffer.from(done.image.slice(done.image.indexOf(',') + 1), 'base64')) : null;
    const { image, ...rest } = done;
    if (header === null) {
      warnings.push({ code: 'image-left-out', message: `The picture in field ${id} is damaged or is not a PNG or JPEG, so it is left out.`, path: `data.fields.${id}.image` });
      out[id] = rest;
      continue;
    }
    budget.bytes += header.decoded + image.length;
    out[id] = done;
  }
  return { ...data, fields: out };
}

async function resolveSignatures(given: PrintData, warnings: Warning[], budget: Budget): Promise<PrintData> {
  const fields = await resolveFilledIn(given, warnings, budget);
  const signatures = fields.signatures;
  if (signatures === undefined) return fields;
  const out: Record<string, Signed> = {};
  for (const [signer, signed] of Object.entries(signatures)) {
    if (signed.image === undefined) {
      out[signer] = signed;
      continue;
    }
    const header = PRINTABLE.test(signed.image) ? await imageHeader(Buffer.from(signed.image.slice(signed.image.indexOf(',') + 1), 'base64')) : null;
    if (header === null) {
      warnings.push({ code: 'image-left-out', message: `The drawn signature of ${signer} is damaged or is not a PNG or JPEG, so it is left out.`, path: `data.signatures.${signer}.image` });
      out[signer] = { ...(signed.text === undefined ? {} : { text: signed.text }), ...(signed.at === undefined ? {} : { at: signed.at }) };
      continue;
    }
    budget.bytes += header.decoded + signed.image.length;
    out[signer] = signed;
  }
  return { ...fields, signatures: out };
}

export async function renderPdf(document: Document, options: PrintOptions): Promise<{ bytes: Buffer; pages: number; warnings: Warning[] }> {
  const warnings: Warning[] = [];
  const filled = fillBody('print', document.body, options.tokens, options.fill, options.base ?? 'document', warnings);
  const budget: Budget = { bytes: 0 };
  const body = await resolvePrint(filled, options, warnings, budget);
  const data = await resolveSignatures(options.data ?? {}, warnings, budget);
  const sandbox = options.sandbox ?? sharedSandbox();
  const limit = sandbox.limits.memoryMb * 1024 * 1024;
  budget.bytes += JSON.stringify(body).length + JSON.stringify(data).length;
  if (budget.bytes > limit) {
    throw new SandboxRefusal(`The document's images decode to ${Math.ceil(budget.bytes / 1024 / 1024)} MB, past the memory limit of ${sandbox.limits.memoryMb} MB.`);
  }
  const out = await sandbox.pdf({ title: options.title, savedAt: options.savedAt ?? '2026-01-01T00:00:00.000Z', body, tokens: options.tokens, data, maxPages: options.maxPages ?? PDF_MAX_PAGES }, options.owner);
  if (out.imagesLeftOut) warnings.push({ code: 'image-left-out', message: 'An image is damaged, so the document is printed without its images.', path: null });
  return { bytes: out.bytes, pages: out.pages, warnings };
}

export async function renderTranscript(job: TranscriptJob, options: { sandbox?: RenderSandbox; owner?: string } = {}): Promise<{ bytes: Buffer; pages: number }> {
  return (options.sandbox ?? sharedSandbox()).transcript(job, options.owner);
}

export async function buildPage(document: Document, options: { title: string; tokens: Tokens; fill: Fill; sandbox?: RenderSandbox; owner?: string }): Promise<{ html: string; warnings: Warning[] }> {
  const warnings: Warning[] = [];
  const body = fillBody('web', document.body, options.tokens, options.fill, 'document', warnings);
  const sandbox = options.sandbox ?? sharedSandbox();
  const { html } = await sandbox.site({ title: options.title, body, tokens: options.tokens }, options.owner);
  return { html, warnings };
}

export { SandboxRefusal };
