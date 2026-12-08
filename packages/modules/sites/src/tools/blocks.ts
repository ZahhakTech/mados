// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, Id, changed, dbOf, kept, notFound, one, placeOf, recordTool, rows, type Place, type RecordUndoTarget } from '@mados/record-core';
import { sameValue, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { BLOCK_KIND, BLOCK_SELECT, BLOCK_TYPE, blockIdsIn, holdsBlock, nodeAt, replaceAt, withoutIds, type BlockRow } from '../blocks.ts';
import { nowIso, type Deps } from '../deps.ts';
import { EMPTY_SITE, SITE_FILE, STYLE_FILE, checkFiles, fileKind, pageOf, pagePath, siteOf, writeJson, SiteNode, type Files } from '../format.ts';
import { DocumentNode } from '../schemas.ts';
import { refuse, saveFiles } from '../save.ts';
import { MODULE, requireProject } from '../store.ts';

const Block = z.object({ id: Id, name: z.string(), kind: z.enum(['global', 'saved']), component: DocumentNode, version: z.number().int() });
const Usage = z.object({ projectId: Id, projectName: z.string(), pageId: Id, published: z.boolean() });

interface BlockState {
  name: string;
  kind: 'global' | 'saved';
  component: SiteNode;
  deletedAt: string | null;
}

const blockOut = (row: BlockRow) => ({ id: row.id, name: row.name, kind: row.kind, component: row.component, version: Number(row.version) });
const stateOf = (row: BlockRow): BlockState => ({ name: row.name, kind: row.kind, component: row.component, deletedAt: row.deleted_at?.toISOString() ?? null });

async function loadBlock(db: ClientBase, place: Place, id: string, lock = false): Promise<BlockRow> {
  const row = await one<BlockRow>(db, `${BLOCK_SELECT} WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL ${lock ? 'FOR UPDATE' : ''}`, [place.subAccountId, place.accountId, id]);
  if (!row) throw notFound();
  return row;
}

async function writeBlock(db: ClientBase, place: Place, id: string, state: BlockState, now: string): Promise<number> {
  const row = await one<{ version: string }>(
    db,
    `UPDATE sites_blocks SET name = $4, kind = $5, component = $6, deleted_at = $7, updated_at = greatest($8::timestamptz, updated_at + interval '1 millisecond'), version = version + 1
     WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version::text AS version`,
    [place.subAccountId, place.accountId, id, state.name, state.kind, JSON.stringify(state.component), state.deletedAt, now],
  );
  if (!row) throw new Error(`block ${id} vanished during the call`);
  return Number(row.version);
}

export const blockUndoTargets: Readonly<Record<string, RecordUndoTarget>> = {
  [BLOCK_KIND]: {
    async lockVersion(db, place, id) {
      const row = await one<{ version: string }>(db, 'SELECT version::text AS version FROM sites_blocks WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, id]);
      return row ? Number(row.version) : null;
    },
    async restore(db, place, id, state) {
      const at = (await one<{ now: Date }>(db, 'SELECT now() AS now'))?.now.toISOString() ?? '';
      const current = await one<BlockRow>(db, `${BLOCK_SELECT} WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`, [place.subAccountId, place.accountId, id]);
      if (!current) throw new Error(`block ${id} is gone`);
      const next = state === null ? { ...stateOf(current), deletedAt: at } : (state as BlockState);
      return { version: await writeBlock(db, place, id, next, at) };
    },
  },
};

function checkComponent(files: Files, component: SiteNode, path: string): void {
  if (holdsBlock(component)) refuse([{ path, message: 'A block cannot hold another block.' }]);
  const probeId = '00000000-0000-7000-8000-000000000000';
  const site = siteOf(files);
  const probe: Files = { ...files, [pagePath(probeId)]: writeJson({ format: 1, kind: 'web', body: [component] }), 'site.json': writeJson({ ...site, pages: [...site.pages, { id: probeId, name: 'Block', path: '/x-block-check' }] }) };
  const problems = checkFiles(probe).problems.filter((p) => p.path.startsWith(pagePath(probeId)));
  if (problems.length > 0) refuse(problems.map((p) => ({ path: `${path}${p.path.slice(p.path.indexOf('#body.0') + '#body.0'.length)}`, message: p.message })));
}

export function blockTools(deps: Deps): AnyTool[] {
  const usesOf = async (db: ClientBase, place: Place, id: string): Promise<z.input<typeof Usage>[]> => {
    const found = await rows<{ id: string; name: string; published: boolean; files: Files }>(
      db,
      `SELECT p.id, p.name, (p.live IS NOT NULL) AS published, v.files FROM sites_projects p
       JOIN sites_versions v ON v.sub_account_id = p.sub_account_id AND v.account_id = p.account_id AND v.project_id = p.id AND v.version = p.draft_version
       WHERE p.sub_account_id = $1 AND p.account_id = $2 AND p.deleted_at IS NULL AND p.purged_at IS NULL AND v.files::text LIKE '%' || $3 || '%'
       ORDER BY p.created_at, p.id`,
      [place.subAccountId, place.accountId, id],
    );
    const out: z.input<typeof Usage>[] = [];
    for (const project of found) {
      for (const page of siteOf(project.files).pages) {
        const body: SiteNode[] = pageOf(project.files, page.id)?.body ?? [];
        const translated = Object.keys(project.files).filter((path) => fileKind(path) === 'content' && path.endsWith(`/${page.id}.json`));
        const inTranslation = translated.some((path) => (project.files[path] ?? '').includes(id));
        if (blockIdsIn(body).includes(id) || inTranslation) out.push({ projectId: project.id, projectName: project.name, pageId: page.id, published: project.published });
      }
    }
    return out;
  };

  const save = recordTool({
    name: 'sites.blocks.save',
    title: 'Save part of a page as a block',
    description:
      'Saves the part of a page at `path` ("body.1", "body.0.children.2") as a global section or a saved block, under a name. A page uses one as { type: "block", props: { blockId } }. A global section stays shared, and the page it came from uses it from now on; a saved block is copied into each page that takes it, when that page is saved.',
    input: z.object({ projectId: Id, pageId: Id, path: z.string().max(200), name: z.string().trim().min(1).max(120), kind: z.enum(['global', 'saved']) }),
    output: Block,
    tables: ['sites_blocks', 'sites_projects', 'sites_versions'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ projectId: EXAMPLE_ID, pageId: EXAMPLE_ID, path: 'body.0', name: 'Footer', kind: 'global' as const }, { projectId: EXAMPLE_ID, pageId: EXAMPLE_ID, path: 'body.0', name: 'Hero', kind: 'saved' as const }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = nowIso(deps);
      const project = await requireProject(db, place, input.projectId, now, { lock: true });
      const page = pageOf(project.files, input.pageId);
      if (!page) refuse([{ path: 'pageId', message: 'This project has no such page.' }]);
      const node = nodeAt(page.body, input.path);
      if (!node) refuse([{ path: 'path', message: `This page has nothing at ${input.path}: name a part such as body.1.` }]);
      const already = node.type === BLOCK_TYPE && typeof node.props?.['blockId'] === 'string' ? await one<BlockRow>(db, `${BLOCK_SELECT} WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL`, [place.subAccountId, place.accountId, node.props['blockId']]) : undefined;
      if (already && input.kind === 'global' && already.kind === 'global' && already.name === input.name) return kept(context, blockOut(already));
      if (holdsBlock(node)) refuse([{ path: 'path', message: 'This part already is, or holds, a block; save the parts around it instead.' }]);
      const component = withoutIds(node);
      const id = uuidv7();
      const state: BlockState = { name: input.name, kind: input.kind, component, deletedAt: null };
      await db.query('INSERT INTO sites_blocks (sub_account_id, account_id, id, name, kind, component, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $7)', [
        place.subAccountId,
        place.accountId,
        id,
        input.name,
        input.kind,
        JSON.stringify(component),
        now,
      ]);
      changed(context, BLOCK_KIND, id, null, { value: state, version: 1 });
      if (input.kind === 'global') {
        const body = replaceAt(page.body, input.path, { type: BLOCK_TYPE, props: { blockId: id } });
        await saveFiles(context, db, place, project, { ...project.files, [pagePath(input.pageId)]: writeJson({ ...page, body }) }, now, { summary: `Saved ${input.name} as a global section` });
      }
      return blockOut(await loadBlock(db, place, id));
    },
  });

  const update = recordTool({
    name: 'sites.blocks.update',
    title: 'Change or delete a block',
    description:
      "Changes a block's component or name: a global section changes every draft that uses it at once (affected names each, so they can be republished together with sites.projects.publish ids), a saved block only what pages take from now on. With delete, sends it to the trash: refused while a global section is used, naming where.",
    input: z.object({ id: Id, component: SiteNode.optional(), name: z.string().trim().min(1).max(120).optional(), delete: z.boolean().optional() }),
    output: z.object({ block: Block, affected: z.array(Usage) }),
    tables: ['sites_blocks'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ id: EXAMPLE_ID, name: 'Footer' }, { id: EXAMPLE_ID, delete: true }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const now = nowIso(deps);
      const row = await loadBlock(db, place, input.id, true);
      const uses = row.kind === 'global' ? await usesOf(db, place, row.id) : [];
      if (input.delete === true) {
        if (uses.length > 0) {
          const where = [...new Set(uses.map((u) => u.projectName))];
          refuse([{ path: 'delete', message: `${row.name} is still used in ${where.join(', ')}. Take it out of those pages first.` }]);
        }
        const next = { ...stateOf(row), deletedAt: now };
        const version = await writeBlock(db, place, row.id, next, now);
        changed(context, BLOCK_KIND, row.id, { value: stateOf(row), version: Number(row.version) }, { value: next, version });
        return { block: { ...blockOut(row), version }, affected: [] };
      }
      let component = row.component;
      if (input.component !== undefined) {
        const first = uses[0];
        const files = first === undefined ? { [SITE_FILE]: writeJson(EMPTY_SITE), [STYLE_FILE]: writeJson({ tokens: {}, css: '', fonts: [] }) } : (await requireProject(db, place, first.projectId, now)).files;
        checkComponent(files, input.component, 'component');
        component = withoutIds(input.component);
      }
      const next: BlockState = { ...stateOf(row), name: input.name ?? row.name, component };
      if (sameValue(next, stateOf(row))) return kept(context, { block: blockOut(row), affected: uses });
      const version = await writeBlock(db, place, row.id, next, now);
      changed(context, BLOCK_KIND, row.id, { value: stateOf(row), version: Number(row.version) }, { value: next, version });
      return { block: blockOut(await loadBlock(db, place, row.id)), affected: uses };
    },
  });

  const usage = recordTool({
    name: 'sites.blocks.usage',
    title: 'Where a block is used',
    description: "Every draft page of the Sub-account's projects that uses a global section, with whether its project is published, so a change can be checked before it is saved. A saved block is copied into pages, so it lists none.",
    input: z.object({ id: Id }),
    output: z.object({ uses: z.array(Usage) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context: ToolContext) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const row = await loadBlock(db, place, input.id);
      return { uses: row.kind === 'global' ? await usesOf(db, place, row.id) : [] };
    },
  });

  const list = recordTool({
    name: 'sites.blocks.list',
    title: 'List global sections and saved blocks',
    description: "The Sub-account's global sections and saved blocks (kind narrows them), by name: each with its component, which a page places as { type: \"block\", props: { blockId } }. Deleted ones are left out.",
    input: z.object({ kind: z.enum(['global', 'saved']).optional() }),
    output: z.object({ blocks: z.array(Block) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{}, { kind: 'global' as const }],
    handler: async (input, context) => {
      const place = placeOf(context.tenant);
      const found = await rows<BlockRow>(dbOf(context), `${BLOCK_SELECT} WHERE sub_account_id = $1 AND account_id = $2 AND deleted_at IS NULL AND ($3::text IS NULL OR kind = $3) ORDER BY lower(name), id LIMIT 500`, [place.subAccountId, place.accountId, input.kind ?? null]);
      return { blocks: found.map(blockOut) };
    },
  });

  return [save, update, usage, list];
}
