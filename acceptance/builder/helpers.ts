// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Harness } from '../../tests/src/boot.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { readPdfPages, type PdfPages } from '../../tests/src/pdf.ts';
import * as B from '../contracts/builder.ts';
import * as BR from '../contracts/brands.ts';
import type { In, Out } from '../contracts/shared.ts';
import { call, done, fresh, rest } from '../_support/crm.ts';

export { B };
export type Project = Out<typeof B.ProjectCreate>;
export type Component = B.Component;

export const c = (type: string, props: Record<string, unknown> = {}, children?: Component[]): Component =>
  children === undefined ? { type, props } : { type, props, children };

export const doc = (kind: B.Kind, body: Component[], format: number = B.FORMAT_VERSION): B.Document => ({ format, kind, body });

export const BOOK_URL = 'https://acme.example/book';

export function welcomeBody(heading = 'Welcome {{contact.first_name|there}}'): Component[] {
  return [c('heading', { text: heading }), c('text', { text: 'Thanks for joining us.' }), c('button', { text: 'Book a call', href: BOOK_URL })];
}

export const HOSTILE_HTML =
  '<p class="promo-note">Spring offer</p><script>document.title="owned"</script><a href="javascript:alert(2)" onclick="steal()">Claim it</a>';

export function invoiceBody(): Component[] {
  return [
    c('page-header', {}, [c('heading', { text: 'Acme invoice' })]),
    c('page-footer', {}, [c('page-number')]),
    c('heading', { text: 'Invoice {{data.number|draft}}' }),
    c('line-items'),
    c('totals'),
  ];
}

export async function save(
  h: Harness,
  expect: Expect,
  kind: B.Kind,
  name: string,
  body: Component[],
  extra: Partial<In<typeof B.ProjectCreate>> = {},
  d: Driver = rest(h, 'Sam'),
): Promise<Project> {
  return done(expect, d, B.ProjectCreate, { name: fresh(name), kind, pages: [{ path: 'index', document: doc(kind, body) }], ...extra }, `saving the ${kind} project '${name}'`);
}

export const welcome = (h: Harness, expect: Expect, heading?: string, d?: Driver) => save(h, expect, 'email', 'Welcome', welcomeBody(heading), {}, d);
export const invoiceLayout = (h: Harness, expect: Expect) => save(h, expect, 'print', 'Invoice layout', invoiceBody());

export async function edit(h: Harness, expect: Expect, project: Project, body: Component[], who = 'Sam', expectedVersion?: number): Promise<Project> {
  return done(
    expect,
    rest(h, who),
    B.ProjectUpdate,
    { id: project.id, pages: [{ path: 'index', document: doc(project.kind, body) }], ...(expectedVersion === undefined ? {} : { expectedVersion }) },
    `${who} saving '${project.name}'`,
  );
}

export async function getProject(h: Harness, expect: Expect, id: string, who = 'Sam'): Promise<Project> {
  return done(expect, rest(h, who), B.ProjectGet, { id }, 'reading the project');
}

export async function allProjects(h: Harness, expect: Expect, who = 'Sam', subAccount = 'Acme'): Promise<Project[]> {
  const all: Project[] = [];
  let cursor: string | undefined;
  do {
    const list = await done(expect, rest(h, who, subAccount), B.ProjectList, { limit: 200, ...(cursor === undefined ? {} : { cursor }) }, 'listing the projects');
    all.push(...list.projects);
    cursor = list.cursor ?? undefined;
  } while (cursor !== undefined);
  return all;
}

export async function named(h: Harness, expect: Expect, name: string): Promise<Project[]> {
  return (await allProjects(h, expect)).filter((p) => p.name === name);
}

export function bodyOf(project: Project): Component[] {
  const first = project.pages[0];
  if (!first) throw new Error(`'${project.name}' has no page`);
  return first.document.body;
}

export function headingOf(project: Project): string | undefined {
  const find = (components: readonly Component[]): string | undefined => {
    for (const one of components) {
      if (one.type === 'heading') return String(one.props?.['text']);
      const inner = find(one.children ?? []);
      if (inner !== undefined) return inner;
    }
    return undefined;
  };
  return find(bodyOf(project));
}

export function sameBody(expect: Expect, actual: readonly Component[], expected: readonly Component[], what: string): void {
  expect.equal(actual.length, expected.length, `${what}: ${expected.length} components`);
  expected.forEach((e, i) => {
    const a = actual[i];
    expect.equal(a?.type, e.type, `${what}: component ${i} is a ${e.type}`);
    for (const [key, value] of Object.entries(e.props ?? {})) expect.equal(a?.props?.[key], value, `${what}: component ${i}'s ${key}`);
    sameBody(expect, a?.children ?? [], e.children ?? [], `${what} > ${e.type}`);
  });
}

export function problemPaths(outcome: Awaited<ReturnType<typeof call>>): string[] {
  return outcome.ok ? [] : (outcome.error.fields ?? []).map((f) => f.path);
}

export async function brandPrimary(h: Harness, expect: Expect, who = 'Sam'): Promise<string> {
  const theme = await done(expect, rest(h, who), BR.ThemeGet, {}, "reading Acme's Brand");
  return theme.colours.primary.toLowerCase();
}

export async function renderEmail(h: Harness, expect: Expect, project: Project, input: Partial<In<typeof B.EmailRender>> = {}, d: Driver = rest(h, 'Sam')) {
  return done(expect, d, B.EmailRender, { projectId: project.id, ...input }, `rendering '${project.name}'`);
}

export async function renderPdf(h: Harness, expect: Expect, project: Project, input: Partial<In<typeof B.PdfRender>> = {}, d: Driver = rest(h, 'Sam')) {
  return done(expect, d, B.PdfRender, { projectId: project.id, ...input }, `rendering '${project.name}' to PDF`);
}

export function tagsWith(html: string, tag: string, needle: string): string[] {
  return [...html.matchAll(new RegExp(`<${tag}\\b[^>]*>`, 'gi'))].map((m) => m[0]).filter((t) => t.includes(needle));
}

export const usd = (units: number): { amountMicros: number; currency: string } => ({ amountMicros: Math.round(units * 1_000_000), currency: 'USD' });

export function lines(n: number, first = 1): NonNullable<B.PrintDataInput['lines']> {
  return Array.from({ length: n }, (_, i) => {
    const price = i === 0 ? first : 1;
    return { name: `Item ${String(i + 1).padStart(2, '0')}`, quantity: 1, unitPrice: usd(price), amount: usd(price) };
  });
}

export function totals(subtotal: number): NonNullable<B.PrintDataInput['totals']> {
  const tax = Math.round(subtotal * 10) / 100;
  return { subtotal: usd(subtotal), taxes: [{ name: 'Sales tax', rate: 10, amount: usd(tax) }], total: usd(subtotal + tax) };
}

export async function readPdf(expect: Expect, base64: string, what: string): Promise<PdfPages> {
  const bytes = Buffer.from(base64, 'base64');
  expect.equal(bytes.subarray(0, 5).toString('latin1'), '%PDF-', `${what}: it is a PDF`);
  return readPdfPages(new Uint8Array(bytes));
}

const flat = (text: string): string => text.replace(/\s+/g, '');
export const has = (text: string, needle: string): boolean => flat(text).includes(flat(needle));
export const occurrences = (text: string, needle: string): number => flat(text).split(flat(needle)).length - 1;

export async function openUrl(h: Harness, url: string): Promise<{ response: Response; body: string }> {
  const response = await h.fetch(url, { method: 'GET', headers: {} });
  return { response, body: await response.text() };
}

export function offAppHost(h: Harness, expect: Expect, url: string, what: string): void {
  const host = new URL(url).host;
  expect.ok(!h.world.brands.some((brand) => brand.host === host), `${what}: ${host} is no Brand's app host`);
}

export function noCookie(expect: Expect, response: Response, what: string): void {
  expect.equal(response.headers.get('set-cookie'), null, `${what}: no cookie is set`);
}

export interface Listener {
  url: string;
  hits: () => number;
  close: () => Promise<void>;
}

export async function privateListener(): Promise<Listener> {
  let hits = 0;
  const server: Server = createServer((_request, response) => {
    hits++;
    response.writeHead(200, { 'content-type': 'image/png' });
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/logo.png`,
    hits: () => hits,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
