// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash } from 'node:crypto';
import { IMPORT_EVENTS, IMPORT_TOOL } from '@mados/engine';
import { ToolError, kept, type AnyTool, type ToolContext } from '@mados/tools';
import * as z from 'zod';
import {
  IMPORT_FINISHED,
  IMPORT_KIND,
  REMOVABLE_MS,
  readHistoryFile,
  type BookingRow,
  type CallRow,
  type ContactRef,
  type ImportData,
  type MessageRow,
  type OptOutRow,
  type OrderRow,
  type PaymentRow,
  type RowKind,
} from '../imports.ts';
import type { ImportSources } from '../sources/port.ts';
import { create, findHere, list, save, type PlatformObject } from '../store.ts';
import { EXAMPLE_ID, Id, actingUser, dbOf, invalid, notFound, platformTool, rows } from '../util.ts';
import { Import, importOut } from './import-out.ts';
import { RUN_CALLS, REMOVE_CALLS, removeFromSource, runFromSource } from './import-sources.ts';

function importEvent(ending: string): string {
  const type = IMPORT_EVENTS.find((t) => t.endsWith(ending));
  if (type === undefined) throw new Error(`@mados/engine hands on no import event ending in ${ending}`);
  return type;
}
const STARTED = importEvent('.started');
const CONTINUED = importEvent('.continued');
const BATCH = 50;
const REMOVE_CHUNK = 500;

const REMOVERS: Readonly<Partial<Record<RowKind, string>>> = {
  message: 'conversations.history.remove',
  call: 'conversations.history.remove',
  booking: 'calendars.history.remove',
  payment: 'payments.history.remove',
  order: 'payments.history.remove',
};
const WRITERS = [
  'contacts.list',
  'contacts.upsert',
  'channel-accounts.list',
  'calendars.list',
  'conversations.inbound.add',
  'conversations.calls.add',
  'calendars.history.add',
  'payments.history.add',
  'payments.orders.history.add',
  'consent.withdraw',
] as const;

class Skip extends Error {}

async function called(context: ToolContext, name: string, input: unknown, key: string): Promise<Record<string, unknown>> {
  const result = await context.tools.call(name, input, { key });
  if (result.ok) return (result.data ?? {}) as Record<string, unknown>;
  throw new Skip(result.error.message);
}

function rowUuid(importId: string, position: number): string {
  const h = createHash('sha256').update(`${importId}:${position}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

interface FoundContact {
  id: string;
  email: string | null;
  phone: string | null;
}

interface RunMemo {
  contacts: Map<string, FoundContact>;
  accounts: Map<string, string | null>;
  calendars: { id: string; name: string }[] | null;
}

const found = (value: unknown): FoundContact | null => {
  const c = value as { id?: unknown; email?: unknown; phone?: unknown } | undefined;
  if (typeof c?.id !== 'string') return null;
  return { id: c.id, email: typeof c.email === 'string' ? c.email : null, phone: typeof c.phone === 'string' ? c.phone : null };
};

async function contactOf(context: ToolContext, memo: RunMemo, ref: ContactRef, key: string): Promise<FoundContact> {
  const email = ref.email?.toLowerCase();
  const memoKey = `${email ?? ''}|${ref.phone ?? ''}`;
  const known = memo.contacts.get(memoKey);
  if (known) return known;
  const any = [...(email ? [{ field: 'email', op: 'is', value: email }] : []), ...(ref.phone ? [{ field: 'phone', op: 'is', value: ref.phone }] : [])];
  const listed = await called(context, 'contacts.list', { filter: { any }, limit: 1, count: false }, `find-${key}`);
  let contact = Array.isArray(listed['contacts']) ? found(listed['contacts'][0]) : null;
  if (contact === null) {
    const [firstName, ...rest] = (ref.name ?? '').split(/\s+/).filter((w) => w !== '');
    const made = await called(
      context,
      'contacts.upsert',
      { ...(email ? { email } : {}), ...(ref.phone ? { phone: ref.phone } : {}), ...(firstName ? { firstName } : {}), ...(rest.length ? { lastName: rest.join(' ') } : {}) },
      `contact-${key}`,
    );
    contact = found(made['contact']);
  }
  if (contact === null) throw new Skip('The Contact could not be found or added.');
  memo.contacts.set(memoKey, contact);
  return contact;
}

async function accountOf(context: ToolContext, memo: RunMemo, channel: string): Promise<string | null> {
  if (memo.accounts.has(channel)) return memo.accounts.get(channel) ?? null;
  const listed = await called(context, 'channel-accounts.list', { channel }, `accounts-${channel}`);
  const first = Array.isArray(listed['channelAccounts']) ? (listed['channelAccounts'][0] as { id?: unknown } | undefined) : undefined;
  const id = typeof first?.id === 'string' ? first.id : null;
  memo.accounts.set(channel, id);
  return id;
}

function statusOf(status: string | undefined): string | undefined {
  const word = (status ?? '').toLowerCase().replace(/[\s_]+/g, '-');
  const said: Readonly<Record<string, string>> = { booked: 'booked', scheduled: 'booked', confirmed: 'confirmed', showed: 'showed', 'showed-up': 'showed', attended: 'showed', completed: 'showed', 'no-show': 'no-show', noshow: 'no-show', cancelled: 'cancelled', canceled: 'cancelled' };
  return said[word];
}

async function writeRow(context: ToolContext, memo: RunMemo, imp: PlatformObject<ImportData>, row: { position: number; kind: RowKind; data: Record<string, unknown> }): Promise<Record<string, unknown>> {
  const key = String(row.position);
  const externalId = (id: unknown) => `import:${imp.id}:${typeof id === 'string' ? id : row.position}`;
  const from = imp.data.source === null ? 'Imported' : `Imported from ${imp.data.source}`;
  switch (row.kind) {
    case 'message': {
      const m = row.data as MessageRow;
      if ((m.channel === 'email' ? m.contact.email : m.contact.phone) === undefined) throw new Skip(m.channel === 'email' ? 'An email needs the Contact\'s email.' : `A ${m.channel} message needs the Contact's phone.`);
      const channelAccountId = m.channel === 'email' ? null : await accountOf(context, memo, m.channel);
      if (m.channel !== 'email' && channelAccountId === null) throw new Skip(`There is no ${m.channel} Channel account here to file it under.`);
      const who = await contactOf(context, memo, m.contact, key);
      const contact = (m.channel === 'email' ? who.email : who.phone) ?? (m.channel === 'email' ? m.contact.email : m.contact.phone) ?? '';
      const outbound = m.direction === 'outbound';
      const written = await called(
        context,
        'conversations.inbound.add',
        {
          ...(channelAccountId === null ? { channel: 'email' } : { channelAccountId }),
          ...(outbound ? { direction: 'outbound', to: [contact], from: 'business' } : { from: contact }),
          ...(m.subject ? { subject: m.subject } : {}),
          body: m.body,
          externalId: externalId(m.id),
          at: m.at,
        },
        `message-${key}`,
      );
      return { messageId: written['id'] ?? null };
    }
    case 'call': {
      const c = row.data as CallRow;
      const contactId = (await contactOf(context, memo, c.contact, key)).id;
      const them = c.contact.phone ?? 'unknown';
      const written = await called(
        context,
        'conversations.calls.add',
        {
          contactId,
          from: c.from ?? (c.direction === 'inbound' ? them : 'business'),
          to: c.to ?? (c.direction === 'inbound' ? 'business' : them),
          at: c.at,
          statusDetail: from,
          call: { callId: rowUuid(imp.id, row.position), direction: c.direction, result: c.outcome ?? 'answered', durationSeconds: c.seconds ?? null },
        },
        `call-${key}`,
      );
      return { messageId: written['id'] ?? null };
    }
    case 'booking': {
      const b = row.data as BookingRow;
      if (memo.calendars === null) {
        const listed = await called(context, 'calendars.list', {}, 'calendars');
        memo.calendars = (Array.isArray(listed['calendars']) ? listed['calendars'] : []).flatMap((c) => {
          const cal = c as { id?: unknown; name?: unknown };
          return typeof cal.id === 'string' && typeof cal.name === 'string' ? [{ id: cal.id, name: cal.name }] : [];
        });
      }
      const wanted = b.calendar.toLowerCase();
      const calendar = memo.calendars.find((c) => c.id === b.calendar || c.name.toLowerCase() === wanted);
      if (!calendar) throw new Skip(`There is no calendar named "${b.calendar}" here.`);
      const contactId = (await contactOf(context, memo, b.contact, key)).id;
      const written = await called(
        context,
        'calendars.history.add',
        {
          calendarId: calendar.id,
          contactId,
          startsAt: b.startsAt,
          ...(b.endsAt ? { endsAt: b.endsAt } : {}),
          ...(b.title ? { title: b.title.slice(0, 200) } : {}),
          ...(statusOf(b.status) ? { status: statusOf(b.status) } : {}),
          externalId: externalId(b.id),
        },
        `booking-${key}`,
      );
      return { bookingId: written['id'] ?? null };
    }
    case 'payment': {
      const p = row.data as PaymentRow;
      const contactId = (await contactOf(context, memo, p.contact, key)).id;
      const written = await called(
        context,
        'payments.history.add',
        {
          contactId,
          amountMicros: Math.round(p.amount * 1_000_000),
          currency: p.currency,
          paidAt: p.paidAt,
          ...(p.description ? { description: p.description } : {}),
          ...(p.number ? { number: p.number } : {}),
          externalId: externalId(p.id),
        },
        `payment-${key}`,
      );
      return { paymentId: written['paymentId'] ?? written['id'] ?? null, invoiceId: written['invoiceId'] ?? null };
    }
    case 'order': {
      const o = row.data as OrderRow;
      const contactId = (await contactOf(context, memo, o.contact, key)).id;
      const written = await called(
        context,
        'payments.orders.history.add',
        {
          contactId,
          placedAt: o.placedAt,
          currency: o.currency,
          lines: o.lines.map((l) => ({ name: l.name, quantity: l.quantity, unitAmountMicros: Math.round(l.amount * 1_000_000) })),
          ...(o.number ? { number: o.number } : {}),
          source: imp.data.source ?? 'import',
          externalId: `order:${externalId(o.id)}`,
        },
        `order-${key}`,
      );
      return { paymentId: written['paymentId'] ?? null, orderId: written['orderId'] ?? null };
    }
    case 'opt-out': {
      const o = row.data as OptOutRow;
      const byEmail = o.channel === 'email' || (o.channel === undefined && o.contact.phone === undefined);
      const address = byEmail ? o.contact.email : o.contact.phone;
      if (address === undefined) throw new Skip(byEmail ? 'An email opt-out needs the email.' : 'This opt-out needs the phone it was for.');
      const destination = byEmail ? { email: address } : { phone: address };
      const holder = await called(context, 'contacts.list', { filter: { field: byEmail ? 'email' : 'phone', op: 'is', value: byEmail ? address.toLowerCase() : address }, limit: 1, count: false }, `holder-${key}`);
      const contactId = Array.isArray(holder['contacts']) ? found(holder['contacts'][0])?.id : undefined;
      const written = await called(
        context,
        'consent.withdraw',
        {
          destination,
          ...(contactId ? { contactId } : {}),
          ...(o.channel ? { channel: o.channel } : {}),
          method: 'import',
          note: o.note ? `${from}: ${o.note}` : from,
          ...(o.at ? { at: o.at } : {}),
        },
        `opt-out-${key}`,
      );
      const entry = written['entry'] as { id?: unknown } | undefined;
      return { entryId: entry?.id ?? null };
    }
  }
}

export function importTools(options: { sources: ImportSources }): AnyTool[] {
  const start = platformTool({
    name: 'imports.start',
    title: 'Start importing history',
    description:
      "Brings another platform's history into this Sub-account: past messages, calls, appointments, payments, orders and opt-outs, each with its own date. The file is JSON (format \"history\", version 1: messages, calls, bookings, payments, orders and optOuts lists) or CSV with a type column. Rows are written in the background as the Import, which sends, charges and books nothing and starts no workflow; imports.get shows the progress and the rows skipped, with why. Imported opt-outs hold at once. The same file again answers the import it started, until that is removed. A finished import can be removed as one batch within 30 days (imports.remove).",
    input: z.object({
      file: z.object({ name: z.string().trim().min(1).max(255), contentBase64: z.string().min(1) }),
      source: z.string().trim().min(1).max(200).optional(),
    }),
    output: Import,
    scope: 'sub-account',
    tables: ['platform_objects', 'platform_import_rows'],
    actionClass: 'compensatable',
    undo: { none: 'Remove a finished import with imports.remove: what it wrote goes to the trash.' },
    permission: { module: 'settings', action: 'manage-settings' },
    examples: [
      {
        file: {
          name: 'history.json',
          contentBase64: Buffer.from(
            JSON.stringify({
              format: 'history',
              version: 1,
              source: 'Another CRM',
              messages: [{ contact: { email: 'ada@example.com', name: 'Ada Lovelace' }, channel: 'email', direction: 'inbound', subject: 'Quote', body: 'Could you send me a quote?', at: '2026-03-04T10:00:00Z' }],
            }),
          ).toString('base64'),
        },
      },
    ],
    handler: async (input, context) => {
      const base64 = input.file.contentBase64.replace(/\s+/g, '');
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) throw invalid('file.contentBase64', 'The file is not base64.');
      const content = Buffer.from(base64, 'base64');
      const file = readHistoryFile(input.file.name, content);
      const fileSha256 = createHash('sha256').update(content).digest('hex');
      const again = await list<ImportData>(dbOf(context), IMPORT_KIND, `o.sub_account_id = $2 AND o.data->>'fileSha256' = $3 AND o.data->>'status' <> 'removed'`, [context.tenant.subAccountId, fileSha256]);
      const first = again[0];
      if (first) return kept(context, await importOut(context, first));
      const skipped = file.rows.filter((r) => r.problem !== null).length;
      const now = new Date(context.now()).toISOString();
      const done = skipped === file.rows.length;
      const imp = await create<ImportData>(context, {
        kind: IMPORT_KIND,
        data: {
          status: done ? 'finished' : 'running',
          source: input.source ?? file.source,
          fileName: input.file.name,
          fileSha256,
          format: file.format,
          total: file.rows.length,
          written: 0,
          skipped,
          byKind: {},
          startedBy: actingUser(context.tenant),
          startedAt: now,
          finishedAt: done ? now : null,
          removedAt: null,
        },
      });
      await dbOf(context).query(
        `INSERT INTO platform_import_rows (sub_account_id, account_id, import_id, position, line, kind, data, outcome, reason)
         SELECT $1, tenancy.account_id(), $2, r.position, r.line, r.kind, r.data, r.outcome, r.reason
           FROM jsonb_to_recordset($3::jsonb) AS r(position integer, line integer, kind text, data jsonb, outcome text, reason text)`,
        [
          imp.subAccountId,
          imp.id,
          JSON.stringify(file.rows.map((r, position) => ({ position, line: r.line, kind: r.kind, data: r.data, outcome: r.problem === null ? null : 'skipped', reason: r.problem }))),
        ],
      );
      if (!done) context.activity.event({ type: STARTED, schemaVersion: 1, recordKind: IMPORT_KIND, recordId: imp.id, data: { importId: imp.id } });
      return importOut(context, imp);
    },
  });

  const get = platformTool({
    name: 'imports.get',
    title: 'Read an import of history',
    description: 'An import of history: whether it is running, finished or removed, how many rows it wrote of each kind, the first rows it skipped with why, and until when it can be removed.',
    input: z.object({ id: Id }),
    output: Import,
    scope: 'sub-account',
    tables: [],
    actionClass: 'read',
    permission: { module: 'settings', action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const imp = await findHere<ImportData>(context, IMPORT_KIND, input.id);
      if (!imp) throw notFound();
      return importOut(context, imp);
    },
  });

  const run = platformTool({
    name: IMPORT_TOOL,
    title: 'Write the next rows of an import',
    description:
      "The Import's own work, which the engine hands it: writes the next rows of its file through the modules that keep each kind, as the Import (history only), skipping a row a module refuses with its reason, and goes on until none waits.",
    input: z.object({ eventId: z.uuid(), type: z.string().min(1), recordKind: z.string().min(1).nullable(), recordId: z.uuid().nullable() }),
    output: Import,
    scope: 'sub-account',
    tables: ['platform_objects', 'platform_import_rows', 'platform_import_links'],
    actionClass: 'compensatable',
    undo: { none: 'Remove the finished import with imports.remove: what it wrote goes to the trash.' },
    principals: ['import'],
    history: true,
    permission: { module: 'settings', action: 'create' },
    calls: [...new Set([...WRITERS, ...RUN_CALLS])],
    examples: [{ eventId: EXAMPLE_ID, type: CONTINUED, recordKind: IMPORT_KIND, recordId: EXAMPLE_ID }],
    handler: async (input, context) => {
      if (input.recordId === null || input.recordId !== context.tenant.principal.id) throw notFound();
      const db = dbOf(context);
      const read = await findHere<ImportData>(context, IMPORT_KIND, input.recordId);
      if (read?.data.api !== undefined) return runFromSource(context, read.id, options.sources);
      const imp = await findHere<ImportData>(context, IMPORT_KIND, input.recordId, { lock: true });
      if (!imp) throw notFound();
      if (imp.data.status !== 'running') return kept(context, await importOut(context, imp));
      const waiting = await rows<{ position: number; kind: RowKind; data: Record<string, unknown> | null }>(
        db,
        `SELECT position, kind, data FROM platform_import_rows
          WHERE sub_account_id = $1 AND account_id = tenancy.account_id() AND import_id = $2 AND outcome IS NULL ORDER BY position LIMIT $3`,
        [imp.subAccountId, imp.id, BATCH],
      );
      const optOuts = waiting[0]?.kind === 'opt-out';
      const batch = waiting.filter((r, i) => (r.kind === 'opt-out') === optOuts && waiting.slice(0, i).every((w) => (w.kind === 'opt-out') === optOuts));
      const memo: RunMemo = { contacts: new Map(), accounts: new Map(), calendars: null };
      const byKind = { ...imp.data.byKind };
      let written = 0;
      let skipped = 0;
      for (const row of batch) {
        let outcome: { outcome: 'written'; written: Record<string, unknown> } | { outcome: 'skipped'; reason: string };
        if (row.data === null) outcome = { outcome: 'skipped', reason: 'This row could not be read.' };
        else {
          try {
            outcome = { outcome: 'written', written: await writeRow(context, memo, imp, { position: row.position, kind: row.kind, data: row.data }) };
          } catch (error) {
            if (!(error instanceof Skip)) throw error;
            outcome = { outcome: 'skipped', reason: error.message.slice(0, 1000) };
          }
        }
        if (outcome.outcome === 'written') {
          written++;
          byKind[row.kind] = (byKind[row.kind] ?? 0) + 1;
        } else skipped++;
        await db.query(
          `UPDATE platform_import_rows SET outcome = $4, reason = $5, written = $6::jsonb, data = NULL
            WHERE sub_account_id = $1 AND account_id = tenancy.account_id() AND import_id = $2 AND position = $3`,
          [imp.subAccountId, imp.id, row.position, outcome.outcome, outcome.outcome === 'skipped' ? outcome.reason : null, outcome.outcome === 'written' ? JSON.stringify(outcome.written) : null],
        );
      }
      const more = await rows<{ more: boolean }>(
        db,
        `SELECT EXISTS (SELECT 1 FROM platform_import_rows WHERE sub_account_id = $1 AND account_id = tenancy.account_id() AND import_id = $2 AND outcome IS NULL) AS more`,
        [imp.subAccountId, imp.id],
      );
      const finished = more[0]?.more !== true;
      const now = new Date(context.now()).toISOString();
      const saved = await save<ImportData>(context, imp, {
        ...imp.data,
        written: imp.data.written + written,
        skipped: imp.data.skipped + skipped,
        byKind,
        ...(finished ? { status: 'finished' as const, finishedAt: now } : {}),
      });
      if (!finished) context.activity.event({ type: CONTINUED, schemaVersion: 1, recordKind: IMPORT_KIND, recordId: imp.id, data: { importId: imp.id } });
      else {
        const total = saved.data.written;
        context.activity.event({
          type: IMPORT_FINISHED,
          schemaVersion: 1,
          recordKind: IMPORT_KIND,
          recordId: imp.id,
          data: {
            importId: imp.id,
            ...(saved.data.startedBy === null
              ? {}
              : { notify: { userIds: [saved.data.startedBy], title: 'Your history import finished', body: `${total} of ${saved.data.total} rows from ${saved.data.fileName} were imported; ${saved.data.skipped} were skipped.` } }),
          },
        });
      }
      return importOut(context, saved);
    },
  });

  const remove = platformTool({
    name: 'imports.remove',
    title: 'Remove an imported batch',
    description:
      'Takes back a finished import as one batch, within 30 days of its finish: the messages, calls, appointments, payments and orders it wrote go to their modules\' trash, and nothing is sent. Opt-outs it recorded stay, as a withdrawal is only ever lifted by the person; Contacts a history file added stay too. An import from another CRM (imports.sources.start) takes back everything it added: its Contacts, Companies, Opportunities, notes, tasks and appointments go to the trash, and the pipelines, calendars, custom fields and custom values it made are deleted; what it only updated keeps the update, which the Activity log can undo.',
    input: z.object({ id: Id }),
    output: Import,
    scope: 'sub-account',
    tables: ['platform_objects', 'platform_import_links'],
    actionClass: 'compensatable',
    undo: { none: 'What was removed can be brought back from each module\'s trash.' },
    permission: { module: 'settings', action: 'manage-settings' },
    calls: [...new Set([...Object.values(REMOVERS), ...REMOVE_CALLS])],
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const imp = await findHere<ImportData>(context, IMPORT_KIND, input.id, { lock: true });
      if (!imp) throw notFound();
      if (imp.data.status === 'removed') return kept(context, await importOut(context, imp));
      if (imp.data.api !== undefined && imp.data.status === 'stopped') {
        if (context.now() > Date.parse(imp.data.startedAt) + REMOVABLE_MS) throw invalid('id', `An import can be removed as one batch only within 30 days; this one started on ${imp.data.startedAt.slice(0, 10)}.`);
        return removeFromSource(context, imp);
      }
      if (imp.data.status === 'running' || imp.data.finishedAt === null) throw invalid('id', 'This import is still running; remove it once it has finished.');
      if (context.now() > Date.parse(imp.data.finishedAt) + REMOVABLE_MS) {
        throw invalid('id', `An import can be removed as one batch only within 30 days of finishing; this one finished on ${imp.data.finishedAt.slice(0, 10)}.`);
      }
      if (imp.data.api !== undefined) return removeFromSource(context, imp);
      const written = await rows<{ kind: RowKind; written: Record<string, unknown> }>(
        dbOf(context),
        `SELECT kind, written FROM platform_import_rows
          WHERE sub_account_id = $1 AND account_id = tenancy.account_id() AND import_id = $2 AND outcome = 'written' AND kind <> 'opt-out' ORDER BY position`,
        [imp.subAccountId, imp.id],
      );
      const ids = new Map<string, string[]>();
      for (const row of written) {
        const tool = REMOVERS[row.kind];
        const id = row.written['messageId'] ?? row.written['bookingId'] ?? row.written['paymentId'];
        if (tool === undefined || typeof id !== 'string') continue;
        ids.set(tool, [...(ids.get(tool) ?? []), id]);
      }
      for (const [tool, all] of ids) {
        for (let i = 0; i < all.length; i += REMOVE_CHUNK) {
          const result = await context.tools.call(tool, { ids: all.slice(i, i + REMOVE_CHUNK) }, { key: `${tool}-${i}` });
          if (!result.ok) throw new ToolError({ ...result.error, message: `Nothing was removed: ${result.error.message}` });
        }
      }
      const saved = await save<ImportData>(context, imp, { ...imp.data, status: 'removed', removedAt: new Date(context.now()).toISOString() });
      return importOut(context, saved);
    },
  });

  const listImports = platformTool({
    name: 'imports.list',
    title: 'List imports of history',
    description: 'The imports of history in this Sub-account, newest first, each as imports.get reads it: running, finished or removed, what it wrote and skipped, and until when it can be removed.',
    input: z.object({ cursor: z.string().max(20).optional(), limit: z.coerce.number().int().min(1).max(50).optional() }),
    output: z.object({ imports: z.array(Import), cursor: z.string().nullable() }),
    scope: 'sub-account',
    tables: [],
    actionClass: 'read',
    permission: { module: 'settings', action: 'view' },
    examples: [{}],
    handler: async (input, context) => {
      const here = context.tenant.subAccountId;
      const all = (await list<ImportData>(dbOf(context), IMPORT_KIND)).filter((i) => i.subAccountId === here).reverse();
      const limit = input.limit ?? 20;
      const offset = Number(input.cursor ?? 0) || 0;
      const page = all.slice(offset, offset + limit);
      const imports = [];
      for (const imp of page) imports.push(await importOut(context, imp));
      return { imports, cursor: offset + limit < all.length ? String(offset + limit) : null };
    },
  });

  return [start, get, listImports, run, remove];
}
