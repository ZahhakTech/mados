// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import {
  EXAMPLE_ID,
  Id,
  actingUser,
  addRejectedFile,
  applyValues,
  dbOf,
  ensureTags,
  findRecords,
  importFileOwner,
  importTable,
  invalid,
  lockContactValues,
  lockOwnerChange,
  lockRoom,
  phoneCountry,
  lockRecords,
  notFound,
  one,
  placeMoneyText,
  placeOf,
  recordTool,
  requireRight,
  rows,
  seesRecord,
  stateOf,
  tagNames,
  userInSubAccount,
  type FileOwner,
  type FilePut,
  followSummaries,
  type FollowTally,
  type Place,
} from '@mados/record-core';
import { normaliseEmail } from '@mados/shared';
import { normalisePhone } from '@mados/shared/phone';
import { kept, queryBoolean, ToolError, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { callTool } from '../nested.ts';
import { addOpportunity, checkedLostReason, fieldsFor, followersAdded, holdLinked, logNewTag, moved, refuseSecondOpen, saveOpportunity, today } from '../opportunity.ts';
import { ImportJob, LocalDate, Source } from '../schemas.ts';
import {
  KIND,
  MODULE,
  adminHere,
  holdPipelines,
  loadPipelines,
  lockContactsOpen,
  namedFor,
  openFor,
  seesPipeline,
  settingsOf,
  typedOf,
  visibleOpportunity,
  visiblePipeline,
  type NewTyped,
  type PipelineRow,
} from '../store.ts';

export const IMPORT_OWNER = 'opportunity-import';
export const IMPORT_START = 'opportunities.import.start';
export const IMPORT_STEP = 'opportunities.import.run';
export const IMPORT_BATCH = 100;

const TARGETS = [
  'name',
  'pipeline',
  'stage',
  'status',
  'lostReason',
  'value',
  'currency',
  'expectedCloseDate',
  'closedOn',
  'source',
  'tags',
  'ownerEmail',
  'followerEmails',
  'email',
  'phone',
  'firstName',
  'lastName',
] as const;
const STATUSES = ['open', 'won', 'lost', 'abandoned'] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type JobStatus = 'queued' | 'running' | 'finished' | 'cancelled';

interface JobRow {
  id: string;
  status: JobStatus;
  rows: number;
  added: number;
  updated: number;
  rejected: number;
  contacts_added: number;
  rejected_file_id: string | null;
  results: Result[];
}

interface StepRow extends Omit<JobRow, 'results'> {
  pipeline_id: string;
  file_name: string;
  content: Buffer | null;
  mapping: Record<string, string | null> | null;
  next_row: number;
  told: string[];
  tally: TallyRow;
}

type TallyRow = [string, [string, number][]][];

const tallyRow = (tally: FollowTally): TallyRow => [...tally].map(([userId, kinds]) => [userId, [...kinds]]);
const tallyOf = (row: TallyRow): FollowTally => new Map(row.map(([userId, kinds]) => [userId, new Map(kinds)]));

interface Result {
  row: number;
  outcome: 'added' | 'updated' | 'rejected';
  opportunityId: string | null;
  contactId: string | null;
  reason: string | null;
}

const JOB_COLUMNS = 'id, status, rows, added, updated, rejected, contacts_added, rejected_file_id';

function jobOut(job: Omit<JobRow, 'results'>, results?: Result[]): z.input<typeof ImportJob> {
  return {
    id: job.id,
    status: job.status,
    rows: job.rows,
    added: job.added,
    updated: job.updated,
    rejected: job.rejected,
    contactsAdded: job.contacts_added,
    rejectedFileId: job.rejected_file_id,
    ...(results ? { results } : {}),
  };
}

export const importOwner: FileOwner = importFileOwner('opportunity_imports');

interface ContactPage {
  contacts: { id: string; email: string | null; phone: string | null; emails: { value: string }[]; phones: { value: string }[] }[];
  cursor: string | null;
}

interface Plan {
  header: string[];
  lines: string[][];
  mapping: Record<string, string | null>;
  pipelineId: string;
}

interface Progress {
  results: Result[];
  contactsAdded: number;
  told: Set<string>;
  tally: FollowTally;
}

function listed(text: string | null): string[] {
  if (text === null) return [];
  return text
    .split(text.includes(';') ? ';' : ',')
    .map((v) => v.trim())
    .filter((v) => v !== '');
}

function dateOf(text: string): string | null {
  const day = /^(\d{4}-\d{2}-\d{2})(?:[T ].*)?$/.exec(text)?.[1] ?? text;
  const parsed = LocalDate.safeParse(day);
  return parsed.success ? parsed.data : null;
}

async function importRows(context: ToolContext, plan: Plan, from: number, to: number, progress: Progress): Promise<void> {
  const db = dbOf(context);
  const place = placeOf(context.tenant);
  const { defs: everyDef, hidden } = await fieldsFor(context, db, place);
  const defs = everyDef.filter((d) => d.deletedAt === null);
  const lines = plan.lines.slice(from, to);
  const at = (line: string[], target: string): string | null => {
    for (const [column, mapped] of Object.entries(plan.mapping)) {
      if (mapped !== target) continue;
      const index = plan.header.indexOf(column);
      const value = index === -1 ? '' : (line[index] ?? '').trim();
      if (value !== '') return value;
    }
    return null;
  };
  let editing: boolean | null = null;
  const mayEdit = async (): Promise<boolean> => {
    if (editing !== null) return editing;
    try {
      await requireRight(context, place, MODULE, 'edit', 'updating an Opportunity from an import row');
      editing = true;
    } catch (error) {
      if (!(error instanceof ToolError) || error.body.code !== 'forbidden') throw error;
      editing = false;
    }
    return editing;
  };

  const country = await phoneCountry(db, place);
  const emailAt = (line: string[]) => {
    const raw = at(line, 'email');
    return raw === null ? null : normaliseEmail(raw) ?? raw.toLowerCase();
  };
  const emails = [...new Set(lines.flatMap((line) => emailAt(line) ?? []))];
  const phoneAt = (line: string[]) => {
    const raw = at(line, 'phone');
    return raw === null ? null : normalisePhone(raw, country) ?? raw;
  };
  const phones = [...new Set(lines.flatMap((line) => phoneAt(line) ?? []))];
  await lockContactValues(db, place, [...emails.map((value) => ({ kind: 'email' as const, value })), ...phones.map((value) => ({ kind: 'phone' as const, value }))]);
  const byValue = new Map<string, string>();
  const conditions = [...(emails.length ? [{ field: 'email', op: 'is', value: emails }] : []), ...(phones.length ? [{ field: 'phone', op: 'is', value: phones }] : [])];
  if (conditions.length) {
    let cursor: string | null = null;
    do {
      const page: ContactPage = await callTool<ContactPage>(context, 'contacts.list', { filter: { any: conditions }, limit: 500, sort: [{ field: 'createdAt', direction: 'asc' }], ...(cursor ? { cursor } : {}) });
      for (const c of page.contacts) {
        for (const v of [c.email, ...c.emails.map((e) => e.value)]) if (v && !byValue.has(`email:${v.toLowerCase()}`)) byValue.set(`email:${v.toLowerCase()}`, c.id);
        for (const v of [c.phone, ...c.phones.map((e) => e.value)]) if (v && !byValue.has(`phone:${v}`)) byValue.set(`phone:${v}`, c.id);
      }
      cursor = page.cursor;
    } while (cursor);
  }

  const needsContact = lines.some((line) => {
    const email = emailAt(line);
    const phone = phoneAt(line);
    return (email !== null || phone !== null) && !(email && byValue.has(`email:${email}`)) && !(phone && byValue.has(`phone:${phone}`));
  });
  if (needsContact) await lockRoom(db, place.subAccountId, 'contact');

  const admin = await adminHere(context, place);
  const visible = async () => (await loadPipelines(db, place, null)).filter((p) => p.deletedAt === null && seesPipeline(p, context.visibility.viewerId, admin));
  const pipelineOf = (list: readonly PipelineRow[], line: string[]): PipelineRow | null => {
    const text = at(line, 'pipeline');
    if (text === null) return list.find((x) => x.id === plan.pipelineId) ?? null;
    return list.find((x) => x.id === text.toLowerCase()) ?? list.find((x) => x.name.toLowerCase() === text.toLowerCase()) ?? null;
  };
  const seen = await visible();
  await holdPipelines(db, place, [plan.pipelineId, ...lines.map((line) => pipelineOf(seen, line)?.id)]);
  if (from === 0) await visiblePipeline(context, place, plan.pipelineId);
  const pipelines = await visible();
  const users = await rows<{ id: string; email: string }>(db, 'SELECT id, lower(email) AS email FROM users WHERE account_id = $1 AND deactivated_at IS NULL', [place.accountId]);
  const byEmail = new Map(users.map((u) => [u.email, u.id]));
  const userIds = new Set(users.map((u) => u.id));
  const working = new Map<string, boolean>();
  const staff = async (text: string): Promise<string | null> => {
    const id = UUID.test(text) ? (userIds.has(text.toLowerCase()) ? text.toLowerCase() : null) : (byEmail.get(text.toLowerCase()) ?? null);
    if (id === null) return null;
    if (!working.has(id)) working.set(id, (await userInSubAccount(db, place, id)).ok);
    return working.get(id) ? id : null;
  };
  const { currency, severalOpen } = await settingsOf(db, place);
  const money = await placeMoneyText(db, place, currency);

  for (const [offset, line] of lines.entries()) {
    const i = from + offset;
    const reject = (reason: string, contactId: string | null = null) => {
      progress.results.push({ row: i + 1, outcome: 'rejected', opportunityId: null, contactId, reason });
    };
    const pipelineText = at(line, 'pipeline');
    const p = pipelineOf(pipelines, line);
    if (!p) {
      reject(pipelineText === null ? "The import's pipeline is no longer there to import into." : `There is no pipeline "${pipelineText}" to import into; one in the trash takes no rows.`);
      continue;
    }
    const stageText = at(line, 'stage');
    const stage = stageText === null ? p.stages[0] : p.stages.find((s) => s.name.toLowerCase() === stageText.toLowerCase());
    if (!stage) {
      reject(`There is no stage "${stageText ?? ''}" in "${p.name}".`);
      continue;
    }
    const statusText = at(line, 'status')?.toLowerCase() ?? null;
    const status = STATUSES.find((s) => s === (statusText ?? 'open'));
    if (!status) {
      reject(`"${statusText ?? ''}" is not a status; use open, won, lost or abandoned.`);
      continue;
    }
    const currencyText = at(line, 'currency');
    if (currencyText !== null && currencyText.toUpperCase() !== currency) {
      reject(`This row is in ${currencyText}, and values here are in the Sub-account's currency, ${currency}.`);
      continue;
    }
    const valueText = at(line, 'value');
    const value = valueText === null ? { amountMicros: 0 } : money.read(valueText);
    if ('problem' in value) {
      reject(value.problem);
      continue;
    }
    if (value.amountMicros < 0) {
      reject(`"${valueText ?? ''}" is below zero, and a value is 0 or more.`);
      continue;
    }
    const amountMicros = value.amountMicros;
    const dates: Record<'expectedCloseDate' | 'closedOn', string | null> = { expectedCloseDate: null, closedOn: null };
    let badDate: string | null = null;
    for (const target of ['expectedCloseDate', 'closedOn'] as const) {
      const text = at(line, target);
      if (text === null) continue;
      dates[target] = dateOf(text);
      if (dates[target] === null) badDate = `"${text}" is not a date; write ${target} as YYYY-MM-DD, such as 2027-03-31.`;
    }
    if (badDate !== null) {
      reject(badDate);
      continue;
    }
    const sourceText = at(line, 'source');
    const source = sourceText === null ? null : Source.safeParse(sourceText);
    if (source !== null && !source.success) {
      reject('The source is longer than 300 characters.');
      continue;
    }
    const ownerText = at(line, 'ownerEmail');
    const ownerId = ownerText === null ? null : await staff(ownerText);
    if (ownerText !== null && ownerId === null) {
      reject(`There is no User ${ownerText.toLowerCase()} who can own it.`);
      continue;
    }
    const followerIds: string[] = [];
    let noFollower: string | null = null;
    for (const text of listed(at(line, 'followerEmails'))) {
      const id = await staff(text);
      if (id === null) noFollower = text;
      else followerIds.push(id);
    }
    if (noFollower !== null) {
      reject(`There is no User ${noFollower.toLowerCase()} who can follow it.`);
      continue;
    }
    const tags = listed(at(line, 'tags'));
    const fields: Record<string, unknown> = {};
    for (const d of defs) {
      const v = at(line, d.key);
      if (v !== null) fields[d.key] = v;
    }
    const email = emailAt(line);
    const phone = phoneAt(line);
    let contactId = (email && byValue.get(`email:${email}`)) || (phone && byValue.get(`phone:${phone}`)) || null;
    try {
      const lostText = at(line, 'lostReason');
      const lostReason = lostText === null ? null : await checkedLostReason(db, place, lostText, `rows.${i}.lostReason`);
      const names = tagNames(tags, `rows.${i}.tags`);
      if (contactId === null) {
        if (email === null && phone === null) {
          reject('The row has no email or phone to find or add its Contact.');
          continue;
        }
        const firstName = at(line, 'firstName') ?? email?.split('@')[0] ?? phone ?? 'Contact';
        const lastName = at(line, 'lastName');
        try {
          const made = await callTool<{ id: string }>(context, 'contacts.create', {
            firstName,
            ...(lastName ? { lastName } : {}),
            ...(email ? { email } : {}),
            ...(phone ? { phone } : {}),
          });
          contactId = made.id;
        } catch (error) {
          if (!(error instanceof ToolError) || error.body.code === 'approval_required' || error.body.code === 'forbidden') throw error;
          reject(`Its Contact could not be added: ${error.message}`);
          continue;
        }
        progress.contactsAdded++;
        if (email) byValue.set(`email:${email}`, contactId);
        if (phone) byValue.set(`phone:${phone}`, contactId);
      }
      const name = at(line, 'name');
      await holdLinked(db, place, [contactId]);
      if ((await findRecords(db, place, [contactId])).get(contactId)?.deletedAt !== null) {
        reject('Its Contact was deleted or merged while the file was imported. Import this row again.', contactId);
        continue;
      }
      const likely = [
        ...(name === null ? [] : await namedFor(db, place, contactId, p.id, name, status)),
        ...(severalOpen || status !== 'open' ? [] : await openFor(db, place, contactId, p.id)),
      ];
      await lockRecords(db, place, likely.map((o) => o.id));
      await lockContactsOpen(db, place, [contactId]);
      let matchId: string | null = null;
      let byOpen = false;
      if (name !== null) {
        const named = await namedFor(db, place, contactId, p.id, name, status);
        const records = await findRecords(db, place, named.map((n) => n.id));
        for (const n of named) {
          const record = records.get(n.id);
          if (record && (await seesRecord(context, place, record))) {
            matchId = n.id;
            break;
          }
        }
      }
      if (matchId === null && !severalOpen && status === 'open') {
        const [open] = await openFor(db, place, contactId, p.id);
        if (open) {
          const record = (await findRecords(db, place, [open.id])).get(open.id);
          if (!record || !(await seesRecord(context, place, record))) {
            reject('Its Contact already has an open Opportunity in this pipeline that you may not see, and the Sub-account allows one per Contact.', contactId);
            continue;
          }
          matchId = open.id;
          byOpen = true;
        }
      }
      const now = new Date(context.now()).toISOString();
      if (matchId !== null) {
        if (!(await mayEdit())) {
          reject(
            byOpen
              ? 'Its Contact already has an open Opportunity in this pipeline, and your Role does not allow you to edit Opportunities, which updating it needs.'
              : 'This row is an Opportunity that is already there, and your Role does not allow you to edit Opportunities, which updating it needs.',
            contactId,
          );
          continue;
        }
        if (ownerId !== null) await lockOwnerChange(db, place, [matchId]);
        const current = await visibleOpportunity(context, place, matchId, { lock: true });
        const was = current.row;
        let next = typedOf(was);
        if (name !== null) next.name = name;
        if (valueText !== null) {
          next.amountMicros = amountMicros;
          next.currency = currency;
        }
        if (stageText !== null && stage.id !== next.stageId) next = moved(next, p.id, stage.id, now);
        if (statusText !== null && status !== was.status) {
          if (status === 'open') await refuseSecondOpen(context, place, was.contactId, was.pipelineId, was.id, `rows.${i}.status`);
          next.status = status;
          const closedBefore = was.closedOn !== null && (was.status === 'won' || was.status === 'lost') ? was.closedOn : null;
          next.closedOn = status === 'won' || status === 'lost' ? (closedBefore ?? today(context.now())) : null;
          next.lostReason = null;
        }
        if ((next.status === 'won' || next.status === 'lost') && dates.closedOn !== null) next.closedOn = dates.closedOn;
        if (next.status === 'lost' && lostReason !== null) next.lostReason = lostReason;
        if (dates.expectedCloseDate !== null) next.expectedCloseDate = dates.expectedCloseDate;
        if (source !== null) next.source = source.data;
        const shared = stateOf(current.record);
        if (ownerId !== null) shared.ownerId = ownerId;
        if (followerIds.length) shared.followerIds = [...new Set([...shared.followerIds, ...followerIds])].sort();
        if (names.length) {
          const made = await ensureTags(db, place, names, (tag) => logNewTag(context, tag));
          shared.tagIds = [...new Set([...shared.tagIds, ...made.map((t) => t.id)])].sort();
        }
        if (Object.keys(fields).length) shared.fields = applyValues(everyDef, current.record.fields, fields, hidden, `rows.${i}.fields`);
        const version = await saveOpportunity(context, db, place, current, next, shared, everyDef, progress.tally);
        if (version !== null) {
          followersAdded(context, matchId, current.record.followerIds, shared.followerIds, progress.told);
          if (next.status !== was.status) {
            context.activity.event({
              type: 'opportunities.status-changed',
              schemaVersion: 1,
              recordKind: KIND,
              recordId: matchId,
              data: { opportunityId: matchId, from: was.status, status: next.status, lostReason: next.lostReason, closedOn: next.closedOn },
            });
          }
        }
        progress.results.push({ row: i + 1, outcome: 'updated', opportunityId: matchId, contactId, reason: null });
        continue;
      }
      const closes = status === 'won' || status === 'lost';
      const typed: NewTyped = {
        name: name ?? `Opportunity ${i + 1}`,
        pipelineId: p.id,
        stageId: stage.id,
        stageEnteredAt: now,
        stageHistory: [{ stageId: stage.id, enteredAt: now }],
        status,
        lostReason: status === 'lost' ? lostReason : null,
        amountMicros,
        currency,
        contactId,
        companyId: null,
        expectedCloseDate: dates.expectedCloseDate,
        closedOn: closes ? (dates.closedOn ?? now.slice(0, 10)) : null,
        source: source?.data ?? null,
        probability: null,
      };
      const id = await addOpportunity(context, db, place, typed, { ownerId, followerIds, tags: names, fields, told: progress.told, tally: progress.tally }, `rows.${i}.`);
      progress.results.push({ row: i + 1, outcome: 'added', opportunityId: id, contactId, reason: null });
    } catch (error) {
      if (!(error instanceof ToolError) || error.body.code === 'not_found' || error.body.code === 'forbidden' || error.body.code === 'approval_required') throw error;
      reject(error.message, contactId);
    }
  }
}

async function rejectedFile(context: ToolContext, files: FilePut, job: { id: string; fileName: string }, table: { header: string[]; lines: string[][] }, results: readonly Result[]): Promise<string | null> {
  const rejected = results.filter((r) => r.outcome === 'rejected').sort((a, b) => a.row - b.row);
  return addRejectedFile(context, files, {
    ownerKind: IMPORT_OWNER,
    ownerId: job.id,
    fileName: job.fileName,
    header: table.header,
    rows: rejected.map((r) => ({ row: r.row, reason: r.reason, cells: table.lines[r.row - 1] ?? [] })),
    reasonLast: true,
  });
}

function countsOf(results: readonly Result[]): { added: number; updated: number; rejected: number } {
  return {
    added: results.filter((r) => r.outcome === 'added').length,
    updated: results.filter((r) => r.outcome === 'updated').length,
    rejected: results.filter((r) => r.outcome === 'rejected').length,
  };
}

async function ownJob(context: ToolContext, db: ClientBase, place: Place, id: string): Promise<StepRow> {
  const job = await one<StepRow>(
    db,
    `SELECT ${JOB_COLUMNS}, pipeline_id, file_name, content, mapping, next_row, told, tally FROM opportunity_imports
     WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE`,
    [place.subAccountId, place.accountId, id],
  );
  if (!job || !(await importOwner.canOpen(context, place, id))) throw notFound();
  return job;
}

async function resultsOf(db: ClientBase, place: Place, id: string): Promise<Result[]> {
  const row = await one<{ results: Result[] }>(db, 'SELECT results FROM opportunity_imports WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, id]);
  return row?.results ?? [];
}

export function importTools(deps: { files: FilePut; background?: boolean }): AnyTool[] {
  const start = recordTool({
    name: IMPORT_START,
    title: 'Import Opportunities',
    description:
      "Imports Opportunities from a CSV file. mapping names, for each CSV column, the field it fills, or null to skip it: name, pipeline (a pipeline's name, for a row that goes to another one than pipelineId), stage (a stage name of the row's pipeline), status, lostReason, value (such as 5,000.50, 5.000,50, 65,00 or $5,000.50: a point or comma before the last one or two digits is the decimal mark, in every Sub-account; another currency's symbol or code rejects the row), currency (must be the Sub-account's), expectedCloseDate and closedOn (YYYY-MM-DD), source, tags (parted by ; or ,), ownerEmail and followerEmails (a User's email or id), email, phone, firstName, lastName, or a custom field key. Each row's Contact is matched by email or phone and added when none matches. Matching: a row updates its Contact's Opportunity of the same name in that pipeline, whatever its status; else, where the Sub-account allows one open Opportunity per Contact, an open row updates the Contact's open one; else it adds one. A row that updates needs edit in Opportunities. A bad row is rejected with its reason and the rest go on. A file of over 100 rows answers once its first 100 are done and goes on in the background: read it with opportunities.import.get and stop it with opportunities.import.cancel. The import is one Activity log entry, undone in one step.",
    input: z.object({
      fileName: z.string().min(1).max(255),
      contentBase64: z.string().max(70_000_000),
      pipelineId: Id,
      mapping: z.record(z.string(), z.string().nullable()),
    }),
    output: ImportJob,
    tables: ['records', 'opportunities', 'record_state', 'record_followers', 'record_tags', 'tags', 'custom_field_index', 'opportunity_imports', 'owned_files'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'create' },
    examples: [
      {
        fileName: 'deals.csv',
        contentBase64: Buffer.from('name,stage,value,email\nAda website,New,5000,ada@example.com\n').toString('base64'),
        pipelineId: EXAMPLE_ID,
        mapping: { name: 'name', stage: 'stage', value: 'value', email: 'email' },
      },
    ],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const p = await visiblePipeline(context, place, input.pipelineId);
      const { defs, hidden } = await fieldsFor(context, db, place);
      const known = [...TARGETS, ...defs.filter((d) => d.deletedAt === null).map((d) => d.key)].filter((target) => !hidden.has(target));
      for (const [column, target] of Object.entries(input.mapping)) {
        if (target === null) continue;
        if (!known.includes(target)) throw invalid(`mapping.${column}`, `There is no field "${target}" to import into. The fields are: ${known.join(', ')}.`);
      }
      const content = Buffer.from(input.contentBase64, 'base64');
      const table = importTable(content);
      if (table === null) throw invalid('contentBase64', 'This file is not a CSV file.');
      if (table.header.length === 0 || table.lines.length === 0) throw invalid('contentBase64', 'The CSV file has no rows under its header.');
      const id = uuidv7();
      const who = [context.tenant.principal.kind, context.tenant.principal.id, actingUser(context.tenant)];

      const background = deps.background === true && table.lines.length > IMPORT_BATCH;
      const first = background ? IMPORT_BATCH : table.lines.length;
      const progress: Progress = { results: [], contactsAdded: 0, told: new Set(), tally: new Map() };
      await importRows(context, { ...table, mapping: input.mapping, pipelineId: p.id }, 0, first, progress);
      const counts = countsOf(progress.results);
      if (background) {
        await db.query(
          `INSERT INTO opportunity_imports (sub_account_id, account_id, id, pipeline_id, file_name, status, rows, added, updated, rejected, contacts_added, results,
             next_row, told, tally, content, mapping, entry_id, created_by_kind, created_by_id, created_for, on_behalf_of, permission_version, surface, approved)
           VALUES ($1, $2, $3, $4, $5, 'running', $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24)`,
          [
            place.subAccountId,
            place.accountId,
            id,
            p.id,
            input.fileName,
            table.lines.length,
            counts.added,
            counts.updated,
            counts.rejected,
            progress.contactsAdded,
            JSON.stringify(progress.results),
            first,
            JSON.stringify([...progress.told]),
            JSON.stringify(tallyRow(progress.tally)),
            content,
            JSON.stringify(input.mapping),
            context.activity.entryId,
            ...who,
            context.tenant.principal.onBehalfOf ?? null,
            context.tenant.permissionVersion,
            context.surface,
            context.approved === true,
          ],
        );
        context.activity.event({ type: 'opportunities.import.started', schemaVersion: 1, data: { importId: id, pipelineId: p.id, rows: table.lines.length, done: first } });
        return jobOut({ id, status: 'running', rows: table.lines.length, ...counts, contacts_added: progress.contactsAdded, rejected_file_id: null });
      }

      const fileId = await rejectedFile(context, deps.files, { id, fileName: input.fileName }, table, progress.results);
      await db.query(
        `INSERT INTO opportunity_imports (sub_account_id, account_id, id, pipeline_id, file_name, status, rows, added, updated, rejected, contacts_added,
           rejected_file_id, results, next_row, created_by_kind, created_by_id, created_for, finished_at)
         VALUES ($1, $2, $3, $4, $5, 'finished', $6, $7, $8, $9, $10, $11, $12, $6, $13, $14, $15, now())`,
        [place.subAccountId, place.accountId, id, p.id, input.fileName, table.lines.length, counts.added, counts.updated, counts.rejected, progress.contactsAdded, fileId, JSON.stringify(progress.results), ...who],
      );
      context.activity.event({ type: 'opportunities.imported', schemaVersion: 1, data: { importId: id, pipelineId: p.id, ...counts, contactsAdded: progress.contactsAdded } });
      for (const event of followSummaries(progress.tally)) context.activity.event(event);
      return jobOut({ id, status: 'finished', rows: table.lines.length, ...counts, contacts_added: progress.contactsAdded, rejected_file_id: fileId });
    },
  });

  const step = recordTool({
    name: IMPORT_STEP,
    nestedIn: [IMPORT_START],
    title: "Run an import's next rows",
    description:
      "An import's step, run by the import runner as part of the opportunities.import.start that started it: the next rows of its file are imported in one transaction as whoever started it, with their rights as they are now, and added to that call's Activity log entry. With failed (why a step could not run), every row left is rejected with that reason and the import ends.",
    input: z.object({ id: Id, failed: z.string().max(2000).optional() }),
    output: ImportJob,
    tables: ['records', 'opportunities', 'record_state', 'record_followers', 'record_tags', 'tags', 'custom_field_index', 'opportunity_imports', 'owned_files'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'create' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const job = await ownJob(context, db, place, input.id);
      if (job.status !== 'queued' && job.status !== 'running') return kept(context, jobOut(job));
      const table = job.content === null ? null : importTable(job.content);
      if (table === null || job.mapping === null) throw new Error(`import ${job.id} holds no file to run`);
      const progress: Progress = { results: [], contactsAdded: 0, told: new Set(job.told), tally: tallyOf(job.tally) };
      let to = Math.min(job.next_row + IMPORT_BATCH, table.lines.length);
      if (input.failed !== undefined) {
        to = table.lines.length;
        for (let i = job.next_row; i < to; i++) progress.results.push({ row: i + 1, outcome: 'rejected', opportunityId: null, contactId: null, reason: `The import stopped before this row: ${input.failed}` });
      } else {
        await importRows(context, { ...table, mapping: job.mapping, pipelineId: job.pipeline_id }, job.next_row, to, progress);
      }
      const done = to >= table.lines.length;
      const counts = countsOf(progress.results);
      const after = {
        id: job.id,
        status: done ? ('finished' as const) : ('running' as const),
        rows: job.rows,
        added: job.added + counts.added,
        updated: job.updated + counts.updated,
        rejected: job.rejected + counts.rejected,
        contacts_added: job.contacts_added + progress.contactsAdded,
        rejected_file_id: done ? await rejectedFile(context, deps.files, { id: job.id, fileName: job.file_name }, table, [...(await resultsOf(db, place, job.id)), ...progress.results]) : null,
      };
      await db.query(
        `UPDATE opportunity_imports SET status = $4, added = $5, updated = $6, rejected = $7, contacts_added = $8, rejected_file_id = $9, results = results || $10::jsonb,
           next_row = $11, told = $12, tally = $13, content = CASE WHEN $4 = 'finished' THEN NULL ELSE content END, finished_at = CASE WHEN $4 = 'finished' THEN now() END
         WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`,
        [place.subAccountId, place.accountId, job.id, after.status, after.added, after.updated, after.rejected, after.contacts_added, after.rejected_file_id, JSON.stringify(progress.results), to, JSON.stringify([...progress.told]), JSON.stringify(tallyRow(progress.tally))],
      );
      context.activity.event(
        done
          ? { type: 'opportunities.imported', schemaVersion: 1, data: { importId: job.id, pipelineId: job.pipeline_id, added: after.added, updated: after.updated, rejected: after.rejected, contactsAdded: after.contacts_added } }
          : { type: 'opportunities.import.progressed', schemaVersion: 1, data: { importId: job.id, rows: job.rows, done: to } },
      );
      if (done) for (const event of followSummaries(progress.tally)) context.activity.event(event);
      return jobOut(after);
    },
  });

  const get = recordTool({
    name: 'opportunities.import.get',
    title: "Read an import's progress",
    description:
      "An import's status (queued, running, finished or cancelled) and its counts so far: added, updated and rejected add up to the rows done, of rows in all. With results, a result per row done (added, updated or rejected, with the reason). Only whoever started it, or an agent acting for the same User, may read it.",
    input: z.object({ id: Id, results: queryBoolean().optional() }),
    output: ImportJob,
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ id: EXAMPLE_ID, results: true }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const job = await one<JobRow>(
        db,
        `SELECT ${JOB_COLUMNS}${input.results === true ? ', results' : ''} FROM opportunity_imports
         WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`,
        [place.subAccountId, place.accountId, input.id],
      );
      if (!job || !(await importOwner.canOpen(context, place, job.id))) throw notFound();
      return jobOut(job, input.results === true ? job.results : undefined);
    },
  });

  const cancel = recordTool({
    name: 'opportunities.import.cancel',
    title: 'Cancel an import',
    description:
      'Stops a running import between batches of rows. The rows already done keep what they did (their Opportunities and Contacts stay, and its counts say how many); the rest are not imported. The rows rejected so far are kept in its rejected-rows file. A cancelled import is undone like a finished one, through the Activity log entry of opportunities.import.start. Only whoever started it, or an agent acting for the same User, may cancel it; one already finished stays finished.',
    input: z.object({ id: Id }),
    output: ImportJob,
    tables: ['opportunity_imports', 'owned_files'],
    actionClass: 'compensatable',
    permission: { module: MODULE, action: 'create' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const job = await ownJob(context, db, place, input.id);
      if (job.status !== 'queued' && job.status !== 'running') return kept(context, jobOut(job));
      const table = job.content === null ? null : importTable(job.content);
      const fileId = table === null ? null : await rejectedFile(context, deps.files, { id: job.id, fileName: job.file_name }, table, await resultsOf(db, place, job.id));
      await db.query(
        `UPDATE opportunity_imports SET status = 'cancelled', rejected_file_id = $4, content = NULL, claimed_until = NULL, finished_at = now()
         WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`,
        [place.subAccountId, place.accountId, job.id, fileId],
      );
      context.activity.event({ type: 'opportunities.import.cancelled', schemaVersion: 1, data: { importId: job.id, rows: job.rows, done: job.next_row } });
      for (const event of followSummaries(tallyOf(job.tally))) context.activity.event(event);
      return jobOut({ ...job, status: 'cancelled', rejected_file_id: fileId });
    },
  });

  return [start, step, get, cancel];
}
