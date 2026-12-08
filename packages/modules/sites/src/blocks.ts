// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { notFound, rows, type Place } from '@mados/record-core';
import type { ClientBase } from 'pg';
import { fileKind, writeJson, type Files, type SiteNode } from './format.ts';

export const BLOCK_KIND = 'sites-block';
export const BLOCK_TYPE = 'block';

export interface BlockRow {
  id: string;
  name: string;
  kind: 'global' | 'saved';
  component: SiteNode;
  version: string;
  deleted_at: Date | null;
}

export const BLOCK_SELECT = 'SELECT id, name, kind, component, version::text AS version, deleted_at FROM sites_blocks';

export async function liveBlocks(db: ClientBase, place: Place, ids: readonly string[]): Promise<Map<string, BlockRow>> {
  if (ids.length === 0) return new Map();
  const found = await rows<BlockRow>(db, `${BLOCK_SELECT} WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[]) AND deleted_at IS NULL`, [place.subAccountId, place.accountId, [...new Set(ids)]]);
  return new Map(found.map((b) => [b.id, b]));
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function blockIdOf(node: SiteNode): string | null | undefined {
  if (node.type !== BLOCK_TYPE) return undefined;
  const id = node.props?.['blockId'];
  return typeof id === 'string' && UUID.test(id) ? id : null;
}

export function withoutIds(node: SiteNode): SiteNode {
  const { props, children } = node;
  const rest = props === undefined ? undefined : Object.fromEntries(Object.entries(props).filter(([key]) => key !== 'id'));
  return { type: node.type, ...(rest !== undefined ? { props: rest } : {}), ...(children !== undefined ? { children: children.map(withoutIds) } : {}) };
}

export function holdsBlock(node: SiteNode): boolean {
  return node.type === BLOCK_TYPE || (node.children ?? []).some(holdsBlock);
}

function bodies(files: Files): { path: string; doc: { body?: SiteNode[] } & Record<string, unknown> }[] {
  const out: { path: string; doc: { body?: SiteNode[] } & Record<string, unknown> }[] = [];
  for (const [path, content] of Object.entries(files)) {
    const kind = fileKind(path);
    if (kind !== 'page' && kind !== 'content') continue;
    try {
      const doc = JSON.parse(content) as { body?: SiteNode[] } & Record<string, unknown>;
      if (Array.isArray(doc.body)) out.push({ path, doc });
    } catch {
    }
  }
  return out;
}

function idsIn(nodes: readonly SiteNode[], into: Set<string>): void {
  for (const node of nodes) {
    const id = blockIdOf(node);
    if (typeof id === 'string') into.add(id);
    if (node.children) idsIn(node.children, into);
  }
}

export function blockIdsIn(nodes: readonly SiteNode[]): string[] {
  const ids = new Set<string>();
  idsIn(nodes, ids);
  return [...ids];
}

export async function resolveSavedBlocks(db: ClientBase, place: Place, files: Files): Promise<Files> {
  const docs = bodies(files);
  const ids = new Set<string>();
  for (const { doc } of docs) idsIn(doc.body ?? [], ids);
  const hasReference = docs.some(({ doc }) => JSON.stringify(doc.body ?? []).includes(`"type":"${BLOCK_TYPE}"`));
  if (!hasReference) return files;
  const found = await liveBlocks(db, place, [...ids]);
  const out: Files = { ...files };
  for (const { path, doc } of docs) {
    let copied = false;
    const walk = (nodes: readonly SiteNode[], at: string): SiteNode[] =>
      nodes.map((node, i) => {
        const here = `${at}.${i}`;
        const id = blockIdOf(node);
        if (id === undefined) return node.children ? { ...node, children: walk(node.children, `${here}.children`) } : node;
        const block = id === null ? undefined : found.get(id);
        if (!block) throw notFound();
        if (block.kind === 'global') return node;
        copied = true;
        return withoutIds(block.component);
      });
    const body = walk(doc.body ?? [], 'body');
    if (copied) out[path] = writeJson({ ...doc, body });
  }
  return out;
}

export function namesBlocks(files: Files): boolean {
  return bodies(files).some(({ doc }) => (doc.body ?? []).some(holdsBlock));
}

export async function withGlobalBlocks(db: ClientBase, place: Place, files: Files): Promise<Files> {
  const docs = bodies(files);
  const ids = new Set<string>();
  for (const { doc } of docs) idsIn(doc.body ?? [], ids);
  if (ids.size === 0) return files;
  const found = await liveBlocks(db, place, [...ids]);
  const out: Files = { ...files };
  for (const { path, doc } of docs) {
    if (!(doc.body ?? []).some(holdsBlock)) continue;
    const walk = (nodes: readonly SiteNode[]): SiteNode[] =>
      nodes.flatMap((node) => {
        const id = blockIdOf(node);
        if (id === undefined) return [node.children ? { ...node, children: walk(node.children) } : node];
        const block = id === null ? undefined : found.get(id);
        return block ? [withoutIds(block.component)] : [];
      });
    out[path] = writeJson({ ...doc, body: walk(doc.body ?? []) });
  }
  return out;
}

export function nodeAt(body: readonly SiteNode[], path: string): SiteNode | null {
  const parts = path.split('.');
  if (parts[0] !== 'body' || parts.length % 2 !== 0) return null;
  let nodes: readonly SiteNode[] = body;
  let found: SiteNode | undefined;
  for (let i = 1; i < parts.length; i += 2) {
    const index = parts[i] ?? '';
    if (!/^\d+$/.test(index)) return null;
    found = nodes[Number(index)];
    if (found === undefined) return null;
    if (i + 1 < parts.length) {
      if (parts[i + 1] !== 'children') return null;
      nodes = found.children ?? [];
    }
  }
  return found ?? null;
}

export function replaceAt(body: readonly SiteNode[], path: string, next: SiteNode): SiteNode[] {
  const parts = path.split('.').slice(1).filter((p) => p !== 'children').map(Number);
  const go = (nodes: readonly SiteNode[], depth: number): SiteNode[] =>
    nodes.map((node, i) => {
      if (i !== parts[depth]) return node;
      if (depth === parts.length - 1) return next;
      return { ...node, children: go(node.children ?? [], depth + 1) };
    });
  return go(body, 0);
}
