// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export interface Block {
  type: string;
  props?: Record<string, unknown>;
  children?: Block[];
}

export interface PropSpec {
  name: string;
  type: string;
  required: boolean;
  token: string | null;
  choices?: string[];
  fields?: { name: string; type: 'text' | 'url' | 'image' }[];
}

export interface ComponentSpec {
  type: string;
  title: string;
  props: PropSpec[];
  children: boolean;
}

export type Path = readonly number[];

export type Holder = 'body' | 'section' | 'columns' | 'column';

export const LAYOUT_TYPES: ReadonlySet<string> = new Set(['section', 'columns', 'column']);

export const samePath = (a: Path | null, b: Path | null): boolean => a !== null && b !== null && a.length === b.length && a.every((x, i) => x === b[i]);
export const pathKey = (path: Path): string => path.join('-');
export const within = (inner: Path, outer: Path): boolean => outer.length <= inner.length && outer.every((x, i) => x === inner[i]);

export function blockAt(blocks: readonly Block[], path: Path): Block | null {
  let list = blocks;
  let found: Block | null = null;
  for (const i of path) {
    found = list[i] ?? null;
    if (!found) return null;
    list = found.children ?? [];
  }
  return found;
}

export function listAt(blocks: readonly Block[], parent: Path): readonly Block[] {
  if (parent.length === 0) return blocks;
  return blockAt(blocks, parent)?.children ?? [];
}

export function holderAt(blocks: readonly Block[], parent: Path): Holder | null {
  if (parent.length === 0) return 'body';
  const type = blockAt(blocks, parent)?.type;
  return type === 'section' || type === 'columns' || type === 'column' ? type : null;
}

export function canHold(holder: Holder, type: string): boolean {
  switch (holder) {
    case 'body':
      return type !== 'column';
    case 'section':
      return type !== 'section' && type !== 'column';
    case 'columns':
      return type === 'column';
    case 'column':
      return !LAYOUT_TYPES.has(type) && type !== 'block';
  }
}

function editList(blocks: readonly Block[], parent: Path, change: (list: Block[]) => Block[]): Block[] {
  if (parent.length === 0) return change([...blocks]);
  const [head, ...rest] = parent;
  return blocks.map((b, i) => (i === head ? { ...b, children: editList(b.children ?? [], rest, change) } : b));
}

export function updateBlock(blocks: readonly Block[], path: Path, change: (b: Block) => Block): Block[] {
  const parent = path.slice(0, -1);
  const index = path.at(-1) ?? 0;
  return editList(blocks, parent, (list) => list.map((b, i) => (i === index ? change(b) : b)));
}

export function insertAt(blocks: readonly Block[], parent: Path, index: number, added: readonly Block[]): Block[] {
  return editList(blocks, parent, (list) => {
    const at = Math.max(0, Math.min(index, list.length));
    return [...list.slice(0, at), ...added, ...list.slice(at)];
  });
}

export function removeAt(blocks: readonly Block[], path: Path): Block[] {
  const parent = path.slice(0, -1);
  const index = path.at(-1) ?? 0;
  return editList(blocks, parent, (list) => list.filter((_, i) => i !== index));
}

export function moveTo(blocks: readonly Block[], from: Path, parent: Path, index: number): { blocks: Block[]; path: Path } | null {
  if (within(parent, from)) return null;
  const moved = blockAt(blocks, from);
  if (!moved) return null;
  const fromParent = from.slice(0, -1);
  const fromIndex = from.at(-1) ?? 0;
  let target = [...parent];
  let at = index;
  if (samePath(fromParent, parent) && fromIndex < index) at -= 1;
  else if (within(parent, fromParent) && parent.length > fromParent.length) {
    const step = parent[fromParent.length] ?? 0;
    if (step > fromIndex) target = [...parent.slice(0, fromParent.length), step - 1, ...parent.slice(fromParent.length + 1)];
  }
  const without = removeAt(blocks, from);
  const length = listAt(without, target).length;
  const clamped = Math.max(0, Math.min(at, length));
  return { blocks: insertAt(without, target, clamped, [moved]), path: [...target, clamped] };
}

export function moveBy(blocks: readonly Block[], path: Path, by: -1 | 1): { blocks: Block[]; path: Path } | null {
  const parent = path.slice(0, -1);
  const index = path.at(-1) ?? 0;
  const next = index + by;
  if (next < 0 || next >= listAt(blocks, parent).length) return null;
  return moveTo(blocks, path, parent, by === 1 ? next + 1 : next);
}

export function duplicateAt(blocks: readonly Block[], path: Path): { blocks: Block[]; path: Path } | null {
  const block = blockAt(blocks, path);
  if (!block) return null;
  const parent = path.slice(0, -1);
  const index = (path.at(-1) ?? 0) + 1;
  return { blocks: insertAt(blocks, parent, index, [structuredClone(block)]), path: [...parent, index] };
}

export function pathsInOrder(blocks: readonly Block[], parent: Path = []): Path[] {
  return blocks.flatMap((b, i) => {
    const path = [...parent, i];
    return [path, ...pathsInOrder(b.children ?? [], path)];
  });
}

export function layoutBlock(count: number): Block {
  if (count <= 1) return { type: 'section', props: {}, children: [] };
  return { type: 'section', props: {}, children: [{ type: 'columns', props: {}, children: Array.from({ length: count }, () => ({ type: 'column', props: {}, children: [] })) }] };
}

export function newBlock(spec: ComponentSpec, words: (type: string) => Record<string, unknown>): Block {
  return { type: spec.type, props: words(spec.type), ...(spec.children ? { children: [] } : {}) };
}
