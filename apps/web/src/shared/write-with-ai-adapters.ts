// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Editor, JSONContent, TextSerializer } from '@tiptap/react';
import type { ToolInput } from '../api/tools.generated.ts';

export interface WriteAdapter {
  read: () => string;
  insert: (text: string) => void;
  replace: (text: string) => void;
}

export type WritePlace = NonNullable<ToolInput<'ai.text.draft'>['place']>;

export interface WriteContext {
  recordId?: string | null | undefined;
  conversationId?: string | null | undefined;
  reviewId?: string | null | undefined;
}

const cursors = new WeakSet<Element>();
const PASSING: ReadonlySet<string> = new Set(['Tab', 'Shift', 'Control', 'Alt', 'Meta', 'Escape']);
if (typeof document !== 'undefined') {
  const mark = (e: Event) => {
    const field = e.target instanceof Element ? e.target.closest('input, textarea, [contenteditable="true"]') : null;
    if (field) cursors.add(field);
  };
  document.addEventListener('pointerdown', mark, true);
  document.addEventListener('input', mark, true);
  document.addEventListener('keydown', (e) => (PASSING.has(e.key) ? undefined : mark(e)), true);
}

export function textareaAdapter(field: () => HTMLTextAreaElement | HTMLInputElement | null, value: () => string, setValue: (text: string) => void, line = false): WriteAdapter {
  const place = (at: number) =>
    window.requestAnimationFrame(() => {
      const el = field();
      el?.focus();
      el?.setSelectionRange(at, at);
    });
  return {
    read: value,
    insert: (text) => {
      const now = value();
      const el = field();
      const own = el && cursors.has(el) && el.selectionStart !== null && el.selectionEnd !== null && !(el.selectionStart === 0 && el.selectionEnd === now.length && now !== '') ? el : null;
      const start = own?.selectionStart ?? now.length;
      const end = own?.selectionEnd ?? now.length;
      const before = now.slice(0, start);
      const after = now.slice(end);
      const added =
        start === now.length
          ? before.trim() === ''
            ? text
            : `${line ? (/\s$/.test(before) ? '' : ' ') : /\n$/.test(before) ? '\n' : '\n\n'}${text}`
          : `${/\S$/.test(before) && /^\S/.test(text) ? ' ' : ''}${text}${/\S$/.test(text) && /^\S/.test(after) ? ' ' : ''}`;
      setValue(`${before}${added}${after}`);
      place(start + added.length);
    },
    replace: (text) => {
      setValue(text);
      place(text.length);
    },
  };
}

const escapeText = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
export const paragraphsOf = (text: string): string => text.split('\n').map((line) => `<p>${escapeText(line)}</p>`).join('');
type PmNode = Editor['state']['doc'];

const schemaSerializers = (schema: Editor['schema']): Record<string, TextSerializer> =>
  Object.fromEntries(Object.entries(schema.nodes).flatMap(([name, node]) => { const toText = node.spec['toText'] as TextSerializer | undefined; return toText ? [[name, toText]] : []; }));
const linesOf = (text: string): JSONContent[] => text.split('\n').map((words) => (words === '' ? { type: 'paragraph' } : { type: 'paragraph', content: [{ type: 'text', text: words }] }));

export function editorAdapter(editor: () => Editor | null, serializers: Readonly<Record<string, TextSerializer>> = {}): WriteAdapter {
  const reading = (e: Editor) => ({ ...schemaSerializers(e.schema), ...serializers });
  return {
    read: () => {
      const e = editor();
      return e && !e.isEmpty ? e.getText({ blockSeparator: '\n', textSerializers: reading(e) }) : '';
    },
    insert: (text) => {
      const e = editor();
      if (!e) return;
      if (e.isEmpty || cursors.has(e.view.dom)) e.chain().focus().insertContent(linesOf(text)).run();
      else e.chain().focus().insertContentAt(e.state.doc.content.size, linesOf(text)).run();
    },
    replace: (text) => {
      const e = editor();
      if (!e) return;
      const read = reading(e);
      const leftOut = (node: PmNode, parent: PmNode, index: number): boolean => {
        const serializer = read[node.type.name];
        if (serializer) return serializer({ node, pos: 0, parent, index, range: { from: 0, to: 0 } }) === '';
        return node.isLeaf && !node.isText;
      };
      const keep = (node: PmNode, parent: PmNode, index: number): JSONContent | null => {
        if (leftOut(node, parent, index)) return node.toJSON() as JSONContent;
        if (node.isLeaf || read[node.type.name]) return null;
        const content: JSONContent[] = [];
        node.forEach((child, _, i) => {
          const kept = keep(child, node, i);
          if (kept) content.push(kept);
        });
        return content.length === 0 ? null : { ...(node.toJSON() as JSONContent), content };
      };
      const doc = e.state.doc;
      const out: JSONContent[] = [];
      let at = -1;
      doc.forEach((node, _, i) => {
        if (leftOut(node, doc, i)) {
          out.push(node.toJSON() as JSONContent);
          return;
        }
        if (at < 0) at = out.length;
        const kept = keep(node, doc, i);
        if (kept) out.push(kept);
      });
      if (at < 0) at = out.length;
      out.splice(at, 0, ...linesOf(text));
      e.chain().focus().setContent({ type: 'doc', content: out }, { emitUpdate: true }).run();
    },
  };
}
