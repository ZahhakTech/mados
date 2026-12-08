// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';

export interface BundleCommit {
  files: Readonly<Record<string, string | Buffer>>;
  author: { name: string; email: string };
  at: Date;
  message: string;
}

const TYPES = { commit: 1, tree: 2, blob: 3 } as const;
type Kind = keyof typeof TYPES;

interface GitObject {
  kind: Kind;
  body: Buffer;
}

export function objectId(kind: Kind, body: Buffer): string {
  return createHash('sha1').update(`${kind} ${body.length}\0`).update(body).digest('hex');
}

type Tree = Map<string, Tree | string>;

function pack(objects: readonly GitObject[]): Buffer {
  const header = Buffer.alloc(12);
  header.write('PACK', 0, 'latin1');
  header.writeUInt32BE(2, 4);
  header.writeUInt32BE(objects.length, 8);
  const parts: Buffer[] = [header];
  for (const object of objects) {
    let size = object.body.length;
    const bytes = [(TYPES[object.kind] << 4) | (size & 0x0f)];
    size >>>= 4;
    while (size > 0) {
      bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) | 0x80;
      bytes.push(size & 0x7f);
      size >>>= 7;
    }
    parts.push(Buffer.from(bytes), deflateSync(object.body));
  }
  const body = Buffer.concat(parts);
  return Buffer.concat([body, createHash('sha1').update(body).digest()]);
}

export function bundleWriter() {
  const objects = new Map<string, GitObject>();
  let bytes = 0;
  let parent: string | null = null;
  const add = (kind: Kind, body: Buffer): string => {
    const id = objectId(kind, body);
    if (!objects.has(id)) {
      objects.set(id, { kind, body });
      bytes += body.length;
    }
    return id;
  };
  const writeTree = (tree: Tree): string => {
    const entries = [...tree.entries()].map(([name, entry]) => ({ name, entry, key: Buffer.from(typeof entry === 'string' ? name : `${name}/`) }));
    entries.sort((a, b) => Buffer.compare(a.key, b.key));
    return add(
      'tree',
      Buffer.concat(
        entries.flatMap(({ name, entry }) => {
          const folder = typeof entry !== 'string';
          return [Buffer.from(`${folder ? '40000' : '100644'} ${name}\0`), Buffer.from(folder ? writeTree(entry) : entry, 'hex')];
        }),
      ),
    );
  };
  return {
    get bytes() {
      return bytes;
    },
    commit(commit: BundleCommit): string {
      const root: Tree = new Map();
      for (const [path, content] of Object.entries(commit.files)) {
        const parts = path.split('/');
        const name = parts.pop() ?? path;
        let folder = root;
        for (const part of parts) {
          const next = folder.get(part);
          if (next instanceof Map) folder = next;
          else {
            const made: Tree = new Map();
            folder.set(part, made);
            folder = made;
          }
        }
        folder.set(name, add('blob', typeof content === 'string' ? Buffer.from(content, 'utf8') : content));
      }
      const when = `${Math.floor(commit.at.getTime() / 1000)} +0000`;
      const person = `${commit.author.name.replace(/[<>\n]/g, '')} <${commit.author.email.replace(/[<>\n]/g, '')}> ${when}`;
      const lines = [`tree ${writeTree(root)}`, ...(parent === null ? [] : [`parent ${parent}`]), `author ${person}`, `committer ${person}`, '', commit.message.trim(), ''];
      parent = add('commit', Buffer.from(lines.join('\n'), 'utf8'));
      return parent;
    },
    finish(): Buffer | null {
      if (parent === null) return null;
      return Buffer.concat([Buffer.from(`# v2 git bundle\n${parent} HEAD\n${parent} refs/heads/main\n\n`, 'utf8'), pack([...objects.values()])]);
    },
  };
}
