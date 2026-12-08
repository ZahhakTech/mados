// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { parseAst } from 'rolldown/parseAst';
import type { PropType } from '@mados/pages';
import type { Problem } from './format.ts';

export const ALLOWED_IMPORTS: ReadonlySet<string> = new Set(['react', 'react/jsx-runtime']);

export const SITE_PACKAGES = [
  'class-variance-authority',
  'clsx',
  'tailwind-merge',
  'radix-ui',
  '@base-ui/react',
  'lucide-react',
  'motion',
  'gsap',
  '@gsap/react',
  'lenis',
  '@number-flow/react',
  '@lottiefiles/dotlottie-react',
  'embla-carousel-react',
  'sonner',
  'cobe',
  'three',
  '@react-three/fiber',
  '@react-three/drei',
] as const;

export const isSitePackage = (id: string): boolean => SITE_PACKAGES.some((name) => id === name || id.startsWith(`${name}/`));

export const EDITABLE_TYPES: readonly PropType[] = ['text', 'rich-text', 'url', 'colour', 'number', 'boolean', 'choice', 'image', 'list'];

export interface EditableProp {
  name: string;
  type: PropType;
  label: string | null;
  default: unknown;
  choices?: readonly string[];
}

export interface ComponentInfo {
  name: string;
  path: string;
  editable: EditableProp[];
  imports: string[];
}

export const MAX_COMPONENT_BYTES = 200_000;

interface Node {
  type: string;
  start?: number;
  [key: string]: unknown;
}

function lineOf(source: string, pos: number): number {
  let line = 1;
  for (let i = 0; i < pos && i < source.length; i++) if (source.charCodeAt(i) === 10) line++;
  return line;
}

function literal(node: Node | null | undefined): unknown {
  if (!node) return undefined;
  switch (node.type) {
    case 'Literal':
      return node['value'];
    case 'TemplateLiteral': {
      const quasis = node['quasis'] as Node[];
      const expressions = node['expressions'] as Node[];
      if (expressions.length > 0) return undefined;
      return (quasis[0]?.['value'] as { cooked?: string } | undefined)?.cooked;
    }
    case 'UnaryExpression':
      if (node['operator'] === '-' && typeof literal(node['argument'] as Node) === 'number') return -(literal(node['argument'] as Node) as number);
      return undefined;
    case 'ArrayExpression':
      return (node['elements'] as (Node | null)[]).map((element) => literal(element));
    case 'ObjectExpression': {
      const out: Record<string, unknown> = {};
      for (const property of node['properties'] as Node[]) {
        if (property.type !== 'Property' || property['computed'] === true) return undefined;
        const key = property['key'] as Node;
        const name = key.type === 'Identifier' ? (key['name'] as string) : key.type === 'Literal' ? String(key['value']) : undefined;
        if (name === undefined) return undefined;
        out[name] = literal(property['value'] as Node);
      }
      return out;
    }
    case 'TSAsExpression':
    case 'TSSatisfiesExpression':
      return literal(node['expression'] as Node);
    default:
      return undefined;
  }
}

function editableProps(value: unknown, at: string, problems: Problem[]): EditableProp[] {
  if (value === undefined) return [];
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    problems.push({ path: at, message: 'editable must be an object of plain values, such as { title: "text", colour: "colour" }.' });
    return [];
  }
  const out: EditableProp[] = [];
  for (const [name, raw] of Object.entries(value as Record<string, unknown>)) {
    const spec = typeof raw === 'string' ? { type: raw } : raw;
    if (spec === null || typeof spec !== 'object' || Array.isArray(spec)) {
      problems.push({ path: `${at}.${name}`, message: `The editable prop ${name} must be a type name, such as "text", or { type, default, label }.` });
      continue;
    }
    const fields = spec as Record<string, unknown>;
    const type = fields['type'];
    if (typeof type !== 'string' || !(EDITABLE_TYPES as readonly string[]).includes(type)) {
      problems.push({ path: `${at}.${name}`, message: `The editable prop ${name} has the type ${JSON.stringify(type)}; the types are: ${EDITABLE_TYPES.join(', ')}.` });
      continue;
    }
    const choices = fields['choices'];
    if (type === 'choice' && (!Array.isArray(choices) || choices.length === 0 || !choices.every((c) => typeof c === 'string'))) {
      problems.push({ path: `${at}.${name}`, message: `The editable prop ${name} is a choice, so it needs choices: a list of words.` });
      continue;
    }
    const prop: EditableProp = { name, type: type as PropType, label: typeof fields['label'] === 'string' ? fields['label'] : null, default: fields['default'] ?? null };
    if (type === 'choice') prop.choices = choices as string[];
    out.push(prop);
  }
  return out;
}

export function readComponent(path: string, source: string): { info: ComponentInfo | null; problems: Problem[] } {
  const problems: Problem[] = [];
  const name = /^components\/([A-Za-z0-9]+)\.(tsx|jsx)$/.exec(path)?.[1] ?? '';
  if (Buffer.byteLength(source) > MAX_COMPONENT_BYTES) {
    return { info: null, problems: [{ path, message: `A component file holds at most ${MAX_COMPONENT_BYTES / 1000} KB.` }] };
  }
  let program: { body: Node[] };
  try {
    program = parseAst(source, { lang: path.endsWith('.jsx') ? 'jsx' : 'tsx' }) as unknown as { body: Node[] };
  } catch (error) {
    const pos = typeof (error as { pos?: unknown }).pos === 'number' ? (error as { pos: number }).pos : 0;
    const lines = String((error as Error).message).split('\n');
    const reason = lines[1] ?? lines[0] ?? 'it does not parse';
    return { info: null, problems: [{ path, message: `Line ${lineOf(source, pos)}: ${reason}.` }] };
  }
  const imports: string[] = [];
  let hasDefault = false;
  let editable: unknown;
  for (const node of program.body) {
    if (node.type === 'ImportDeclaration' || (node.type === 'ExportNamedDeclaration' && node['source']) || node.type === 'ExportAllDeclaration') {
      const from = String((node['source'] as Node)['value']);
      const line = lineOf(source, node.start ?? 0);
      const local = /^\.\/([A-Z][A-Za-z0-9]*)(?:\.(?:tsx|jsx))?$/.exec(from)?.[1];
      if (local !== undefined) imports.push(local);
      else if (!ALLOWED_IMPORTS.has(from) && !isSitePackage(from)) {
        problems.push({ path, message: `Line ${line}: "${from}" cannot be imported. A component imports only react, the project's other components ("./Name") and the site packages: ${SITE_PACKAGES.join(', ')}.` });
      }
    }
    if (node.type === 'ExportDefaultDeclaration') hasDefault = true;
    if (node.type === 'ExportNamedDeclaration') {
      const declaration = node['declaration'] as Node | null;
      for (const specifier of (node['specifiers'] as Node[] | undefined) ?? []) {
        if ((specifier['exported'] as Node | undefined)?.['name'] === 'default') hasDefault = true;
      }
      if (declaration?.type === 'VariableDeclaration') {
        for (const declarator of declaration['declarations'] as Node[]) {
          if ((declarator['id'] as Node)['name'] !== 'editable') continue;
          editable = literal(declarator['init'] as Node);
          if (editable === undefined) problems.push({ path, message: `Line ${lineOf(source, declarator.start ?? 0)}: editable must be written out as plain values, such as { title: "text" }.` });
        }
      }
    }
  }
  if (!hasDefault) problems.push({ path, message: `${name} needs a default export: the React component itself.` });
  const props = editableProps(editable ?? undefined, `${path}#editable`, problems);
  return { info: problems.length > 0 ? null : { name, path, editable: props, imports }, problems };
}
