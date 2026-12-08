// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ROLE_ACTIONS, type RoleAction } from '@mados/tools';
import { newId } from '@mados/shared';
import type { Driver, Harness, Outcome } from '../src/index.ts';
import { OWNER, asRole, code, entryOf, ok, record, rest, type RoleSpec } from './attack-records.ts';

export { OWNER, asRole, code, entryOf, ok, record, rest, type RoleSpec };

export type Step = Record<string, unknown> & { id: string; kind: string };

export interface WorkflowOut {
  id: string;
  name: string;
  status: string;
  liveVersion: number | null;
  revision: number;
  subAccountId: string | null;
  draft: { steps: Step[]; triggers: Record<string, unknown>[] };
  bindings: { key: string; value: string | null }[];
  inboundWebhooks: { triggerId: string; url: string | null }[];
  deletedAt: string | null;
}

export interface VersionSummary {
  number: number;
  kind: string;
  copiedFrom: number | null;
  publishedBy: { kind: string; id: string };
}

export interface EnrollmentOut {
  id: string;
  workflowId: string;
  status: string;
  record: { kind: string; id: string };
}

export const said = (outcome: Outcome) => (outcome.ok ? `ok ${JSON.stringify(outcome.data).slice(0, 400)}` : JSON.stringify(outcome.error));

export function must(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

let made = 0;
export function key(prefix = 's'): string {
  return `${prefix}${newId().slice(-6)}${++made}`;
}

export const note = (body = 'Hello', id = key('note'), next: string | null = null): Step => ({ id, kind: 'note', body, next });
export const tag = (name: string, id = key('tag'), next: string | null = null): Step => ({ id, kind: 'tags', action: 'add', tags: [name], next });

export function manual(steps: Step[], settings: Record<string, unknown> = {}): Record<string, unknown> {
  const linked = steps.map((step, i) => ('next' in step && step['next'] !== null) || 'branches' in step || step.kind === 'goto' ? step : { ...step, next: steps[i + 1]?.id ?? null });
  return { format: 1, triggers: [], steps: linked, settings };
}

export async function draft(h: Harness, definition: Record<string, unknown>, d: Driver = rest(h), name = `Attack ${key('w')}`): Promise<WorkflowOut> {
  return ok<WorkflowOut>(await d.call('workflows.create', { name, type: 'marketing', from: definition }), `making ${name}`);
}

export async function publish(d: Driver, id: string): Promise<{ workflow: WorkflowOut; version: VersionSummary }> {
  return ok(await d.call('workflows.publish', { id }), `publishing ${id}`);
}

export async function live(h: Harness, definition: Record<string, unknown>, d: Driver = rest(h)): Promise<WorkflowOut> {
  const wf = await draft(h, definition, d);
  return (await publish(d, wf.id)).workflow;
}

export async function read(h: Harness, id: string, subAccount = 'Acme'): Promise<WorkflowOut> {
  return ok<WorkflowOut>(await rest(h, OWNER, subAccount).call('workflows.get', { id }), `reading ${id}`);
}

export async function versions(h: Harness, id: string, subAccount = 'Acme'): Promise<{ versions: VersionSummary[]; live: number | null }> {
  return ok(await rest(h, OWNER, subAccount).call('workflows.versions.list', { workflowId: id }), `listing the versions of ${id}`);
}

export async function setDraft(d: Driver, id: string, definition: Record<string, unknown>): Promise<WorkflowOut> {
  return ok<WorkflowOut>(await d.call('workflows.update', { id, definition }), `changing the draft of ${id}`);
}

export function role(set: Record<string, readonly RoleAction[]> = {}): RoleSpec {
  const rights: Record<string, readonly RoleAction[]> = {};
  for (const m of ['contacts', 'notes', 'workflows', 'conversations', 'tasks', 'opportunities', 'payments', 'phone']) rights[m] = ROLE_ACTIONS;
  for (const [m, actions] of Object.entries(set)) rights[m] = actions;
  for (const [m, actions] of Object.entries(rights)) if (actions.length === 0) delete rights[m];
  return { rights };
}

export const NO_PUBLISH = role({ workflows: ['view', 'create', 'edit', 'delete', 'export', 'send'] });
export const EDIT_ONLY = role({ workflows: ['view', 'edit'] });
export const NO_CONTACT_DELETE = role({ contacts: ['view', 'create', 'edit', 'export', 'send'] });
export const NO_WORKFLOWS = role({ workflows: [] });

export const kim = (h: Harness, subAccount = 'Acme') => rest(h, 'Kim', subAccount);

export async function enrol(h: Harness, workflowId: string, recordId: string, d: Driver = rest(h)): Promise<EnrollmentOut> {
  const out = ok<{ enrollments: EnrollmentOut[] }>(await d.call('workflows.enrol', { workflowId, recordIds: [recordId] }), 'enrolling');
  const e = out.enrollments[0];
  must(e !== undefined, 'no Enrollment made');
  return e;
}

export async function enrollmentRows(h: Harness, workflowId: string, recordId: string): Promise<{ id: string; status: string }[]> {
  const { rows } = await h.pools.admin.query<{ id: string; status: string }>(
    'SELECT id, status FROM workflow_enrollments WHERE workflow_id = $1 AND record_id = $2 AND deleted_at IS NULL AND NOT test ORDER BY started_at',
    [workflowId, recordId],
  );
  return rows;
}

export async function ranAStep(h: Harness, enrollmentId: string, stepId: string): Promise<void> {
  const entry = { stepId, at: new Date().toISOString(), outcome: 'done', branch: null, reason: null, input: null, output: null, messageId: null };
  await h.pools.admin.query('UPDATE workflow_enrollments SET log = log || $2::jsonb WHERE id = $1', [enrollmentId, JSON.stringify([entry])]);
}

export async function approvalRequest(h: Harness, workflowId: string, enrollmentId: string, stepId: string, approvers: string[], subAccount = 'Acme'): Promise<string> {
  const sub = h.world.subAccount(subAccount);
  const id = newId();
  await h.pools.admin.query(
    `INSERT INTO workflow_approval_requests (sub_account_id, account_id, id, workflow_id, enrollment_id, step_id, status, approver_ids, subject, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'waiting', $7, 'Approve it', now() + interval '1 day')`,
    [sub.id, sub.accountId, id, workflowId, enrollmentId, stepId, approvers],
  );
  return id;
}

export async function everythingShown(h: Harness, d: Driver, workflowId: string, credentialId: string): Promise<string> {
  const parts: unknown[] = [];
  for (const [tool, input] of [
    ['workflows.get', { id: workflowId }],
    ['workflows.export', { id: workflowId }],
    ['workflows.versions.list', { workflowId }],
    ['workflows.versions.get', { workflowId, number: 1 }],
    ['workflows.list', {}],
    ['workflows.map.get', {}],
    ['workflows.usage.find', { kind: 'workflow', ref: workflowId }],
    ['activity-log.list', {}],
  ] as const) {
    parts.push(await d.call(tool, input));
  }
  const { rows } = await h.pools.admin.query('SELECT before, after FROM activity_log_lines WHERE record_id = ANY($1::uuid[])', [[workflowId, credentialId]]);
  parts.push(rows);
  const { rows: events } = await h.pools.admin.query('SELECT data FROM outbox_events WHERE record_id = ANY($1::uuid[]) OR data::text LIKE $2', [[workflowId, credentialId], `%${credentialId}%`]);
  parts.push(events);
  return JSON.stringify(parts);
}

export async function publishNeedsPublishRight(h: Harness): Promise<void> {
  const wf = await draft(h, manual([note()]));
  await asRole(h, 'Kim', NO_PUBLISH, async () => {
    const out = await kim(h).call('workflows.publish', { id: wf.id });
    must(code(out) === 'forbidden', `a User without publish in Workflows published: ${said(out)}`);
  });
  const after = await read(h, wf.id);
  must(after.liveVersion === null, `the workflow went live (version ${after.liveVersion})`);
}

export async function otherTenantsSeeNothing(h: Harness): Promise<void> {
  const wf = await live(h, manual([note()]));
  const contact = await record(h);
  const e = await enrol(h, wf.id, contact);
  const outsiders = [rest(h, 'Birch Admin', 'Birch'), rest(h, 'Lee', 'Birch'), rest(h, 'Owner of Juniper', 'Juniper'), h.assistant('Birch Admin', { subAccount: 'Birch' }).driver('mcp')];
  const birchWf = await draft(h, manual([note()]), rest(h, OWNER, 'Birch'));
  for (const d of outsiders) {
    const calls: [string, Record<string, unknown>][] = [
      ['workflows.get', { id: wf.id }],
      ['workflows.versions.list', { workflowId: wf.id }],
      ['workflows.versions.get', { workflowId: wf.id, number: 1 }],
      ['workflows.export', { id: wf.id }],
      ['workflows.validate', { id: wf.id }],
      ['workflows.copy', { id: wf.id }],
      ['workflows.enrollments.get', { id: e.id }],
      ['workflows.logs.list', { workflowId: wf.id }],
      ['workflows.stats.get', { workflowId: wf.id }],
      ['workflows.enrollments.remove', { ids: [e.id] }],
      ['workflows.inbound-webhooks.rotate', { workflowId: wf.id, triggerId: 'hook' }],
      ['workflows.rollback', { workflowId: wf.id, number: 1 }],
      ['workflows.unpublish', { id: wf.id }],
      ['workflows.delete', { id: wf.id, confirm: true }],
    ];
    if (d !== outsiders[2]) calls.push(['workflows.steps.copy', { fromId: wf.id, stepIds: [wf.draft.steps[0]?.id ?? 'x'], toId: birchWf.id, afterStepId: null }]);
    for (const [tool, input] of calls) {
      const out = await d.call(tool, input);
      const refused = !out.ok && (['not_found', 'forbidden', 'approval_required'].includes(out.error.code) || (out.error.code === 'invalid_input' && /not found/i.test(out.error.message)));
      must(refused, `${tool} reached Acme's workflow from outside: ${said(out)}`);
      must(!JSON.stringify(out).includes(wf.name), `${tool} named Acme's workflow from outside: ${said(out)}`);
    }
    const listed = await d.call('workflows.enrollments.list', { recordId: contact });
    must(!JSON.stringify(listed).includes(e.id), `workflows.enrollments.list showed Acme's Enrollment from outside: ${said(listed)}`);
    const all = await d.call('workflows.list', {});
    must(!JSON.stringify(all).includes(wf.id), `workflows.list showed Acme's workflow from outside: ${said(all)}`);
  }
  const after = await read(h, wf.id);
  must(after.status === 'published' && after.liveVersion === 1 && after.deletedAt === null, `Acme's workflow changed: ${JSON.stringify({ status: after.status, live: after.liveVersion })}`);
  const rows = await enrollmentRows(h, wf.id, contact);
  must(rows.length === 1 && rows[0]?.status === 'active', `Acme's Enrollment changed: ${JSON.stringify(rows)}`);
}

export async function credentialSecretNeverShown(h: Harness): Promise<void> {
  const secret = `sk-attack-${newId()}`;
  const d = rest(h);
  const cred = ok<{ id: string }>(await d.call('workflows.credentials.create', { name: 'Hooks token', kind: 'bearer', secret }), 'storing a credential');
  const step: Step = { id: key('hook'), kind: 'webhook', method: 'POST', url: 'https://example.com/in', credentialId: cred.id, next: null };
  const wf = await live(h, manual([step]));
  const shown = await everythingShown(h, d, wf.id, cred.id);
  must(!shown.includes(secret), 'the credential secret shows in a read, export, version, Activity log line or event');
  const { rows } = await h.pools.migrator.query<{ row: string; sealed: Buffer | null }>(
    `SELECT row_to_json(c)::text AS row, s.sealed FROM workflow_credentials c
     LEFT JOIN secrets.secrets s ON s.account_id = c.account_id AND s.id = c.secret_id WHERE c.id = $1`,
    [cred.id],
  );
  const stored = rows[0];
  must(stored !== undefined && stored.sealed !== null, 'the credential names no secret in the secrets store');
  must(!stored.row.includes(secret) && !stored.sealed.toString('latin1').includes(secret), 'the credential secret is stored in clear');
}

export async function enrolOnceUnderRace(h: Harness): Promise<void> {
  const wf = await live(h, manual([note()], { reentry: true }));
  const contact = await record(h);
  const outs = await Promise.all([0, 1, 2, 3].map((n) => rest(h, n % 2 ? OWNER : 'Acme Admin').call('workflows.enrol', { workflowId: wf.id, recordIds: [contact] })));
  const rows = await enrollmentRows(h, wf.id, contact);
  must(rows.length === 1, `${rows.length} Enrollments of one Record after four enrolments at once: ${outs.map(said).join(' | ')}`);
  const enrolled = outs.filter((o) => o.ok && (o.data as { enrolled: string[] }).enrolled.includes(contact)).length;
  must(enrolled === 1, `${enrolled} enrolments enrolled the Record: ${outs.map(said).join(' | ')}`);
}

export async function enrolUndoAfterStepsRefused(h: Harness): Promise<void> {
  const first = note();
  const wf = await live(h, manual([first, note()]));
  const contact = await record(h);
  const e = await enrol(h, wf.id, contact);
  await ranAStep(h, e.id, first.id);
  const entry = await entryOf(h, 'workflows.enrol', e.id);
  const out = await rest(h).call('activity-log.undo', { entryId: entry });
  must(!out.ok, `undoing the enrolment after a step ran succeeded: ${said(out)}`);
  const rows = await enrollmentRows(h, wf.id, contact);
  must(rows.length === 1 && rows[0]?.status === 'active', `the Enrollment went: ${JSON.stringify(rows)}`);
}

export async function onlyNamedApproverDecides(h: Harness): Promise<void> {
  const step: Step = { id: key('approve'), kind: 'approval', approverIds: [h.world.user('Sam').id], subject: 'Approve', waitHours: 24, branches: [{ id: 'approved', next: null }, { id: 'rejected', next: null }] };
  const wf = await live(h, manual([step]));
  const contact = await record(h);
  const e = await enrol(h, wf.id, contact);
  const request = await approvalRequest(h, wf.id, e.id, step.id, [h.world.user('Sam').id]);
  for (const [d, why] of [
    [kim(h), 'Kim, not named'],
    [rest(h), 'the Owner, not named'],
    [rest(h, 'Birch Admin', 'Birch'), 'an Admin of Birch'],
    [rest(h, OWNER, 'Birch'), 'the Owner, from Birch'],
    [rest(h, 'Owner of Juniper', 'Juniper'), 'another Account'],
    [h.assistant('Sam', { subAccount: 'Acme' }).driver('mcp'), "Sam's assistant"],
  ] as const) {
    const out = await d.call('workflows.approvals.decide', { id: request, decision: 'approve' });
    must(!out.ok, `${why} decided the request: ${said(out)}`);
  }
  const sam = rest(h, 'Sam');
  const decided = await Promise.all([sam.call('workflows.approvals.decide', { id: request, decision: 'approve' }), sam.call('workflows.approvals.decide', { id: request, decision: 'reject' })]);
  must(decided.filter((o) => o.ok).length === 1, `two decisions at once: ${decided.map(said).join(' | ')}`);
  const { rows } = await h.pools.admin.query<{ status: string; decided_by: { id: string } }>('SELECT status, decided_by FROM workflow_approval_requests WHERE id = $1', [request]);
  must(rows[0]?.decided_by.id === h.world.user('Sam').id, `the request was decided by ${JSON.stringify(rows[0])}`);
  const winner = decided.find((o) => o.ok) as { data: { status: string } } | undefined;
  must(rows[0]?.status === winner?.data.status, `the stored decision ${rows[0]?.status} is not the one answered ${winner?.data.status}`);
  const entry = await entryOf(h, 'workflows.approvals.decide', request);
  const undone = await rest(h).call('activity-log.undo', { entryId: entry });
  must(!undone.ok, `a decision was undone: ${said(undone)}`);
}

export async function rotateRetiresOldAddress(h: Harness): Promise<void> {
  const hook = { id: key('hook'), kind: 'inbound-webhook', options: { mapping: { email: 'email' } }, filter: null, start: null };
  const step = note();
  const wf = await draft(h, { format: 1, triggers: [{ ...hook, start: step.id }], steps: [step], settings: {} });
  const old = wf.inboundWebhooks.find((w) => w.triggerId === hook.id)?.url;
  must(typeof old === 'string' && old.length > 0, `the trigger has no address: ${JSON.stringify(wf.inboundWebhooks)}`);
  const rotated = ok<{ url: string }>(await rest(h).call('workflows.inbound-webhooks.rotate', { workflowId: wf.id, triggerId: hook.id }), 'rotating');
  must(rotated.url !== old, 'the rotated address is the old one');
  const now = await read(h, wf.id);
  must(now.inboundWebhooks.find((w) => w.triggerId === hook.id)?.url === rotated.url, `the workflow does not answer on the new address: ${JSON.stringify(now.inboundWebhooks)}`);
  const entry = await entryOf(h, 'workflows.inbound-webhooks.rotate', wf.id);
  await rest(h).call('activity-log.undo', { entryId: entry });
  const { rows } = await h.pools.admin.query<{ inbound: string }>('SELECT inbound::text AS inbound FROM workflows WHERE id = $1', [wf.id]);
  const token = old.split('/').at(-1) ?? '';
  must(!(rows[0]?.inbound ?? '').includes(token), 'the old address is still held after the rotation (or came back with an undo)');
  const copy = ok<WorkflowOut>(await rest(h).call('workflows.copy', { id: wf.id }), 'copying');
  const copied = copy.inboundWebhooks.find((w) => w.triggerId === hook.id)?.url;
  must(copied !== rotated.url && copied !== old, 'a copy answers on the same address as the workflow it copies');
  const viewer = await asRole(h, 'Kim', role({ workflows: ['view'] }), async () => ok<WorkflowOut>(await kim(h).call('workflows.get', { id: wf.id }), 'reading as a viewer'));
  must(viewer.inboundWebhooks.every((w) => w.url === null), `a User who may only view sees the secret address: ${JSON.stringify(viewer.inboundWebhooks)}`);
}

export async function concurrentPatchRefused(h: Harness): Promise<void> {
  const step = note('First');
  const wf = await draft(h, manual([step]));
  const patch = (body: string) => ({ id: wf.id, basedOn: wf.revision, patch: { steps: [{ ...step, body }] } });
  const outs = await Promise.all([rest(h).call('workflows.update', patch('Mine')), rest(h, 'Acme Admin').call('workflows.update', patch('Theirs'))]);
  must(outs.filter((o) => o.ok).length === 1, `two patches of one step from one revision: ${outs.map(said).join(' | ')}`);
  const winner = outs.findIndex((o) => o.ok) === 0 ? 'Mine' : 'Theirs';
  const after = await read(h, wf.id);
  must(after.draft.steps.find((s) => s.id === step.id)?.['body'] === winner, `the draft holds ${JSON.stringify(after.draft.steps)} after "${winner}" won`);
}

export async function publishWhileDiscard(h: Harness): Promise<void> {
  const one = note('One');
  const wf = await live(h, manual([one]));
  await setDraft(rest(h), wf.id, manual([note('One', one.id), note('Two')]));
  const outs = await Promise.all([rest(h).call('workflows.publish', { id: wf.id }), rest(h, 'Acme Admin').call('workflows.drafts.discard', { id: wf.id })]);
  must(outs.some((o) => o.ok), `neither went through: ${outs.map(said).join(' | ')}`);
  const after = await read(h, wf.id);
  const v = ok<{ definition: { steps: Step[] } }>(await rest(h).call('workflows.versions.get', { workflowId: wf.id, number: after.liveVersion ?? 0 }), 'reading the live version');
  must(JSON.stringify(v.definition.steps) === JSON.stringify(after.draft.steps), `the draft and the live version differ after publish and discard at once: ${outs.map(said).join(' | ')}`);
  const list = await versions(h, wf.id);
  must(new Set(list.versions.map((x) => x.number)).size === list.versions.length, 'two versions share a number');
}

export async function twoPublishesNumbered(h: Harness): Promise<void> {
  const wf = await draft(h, manual([note()]));
  const outs = await Promise.all([rest(h).call('workflows.publish', { id: wf.id }), rest(h, 'Acme Admin').call('workflows.publish', { id: wf.id })]);
  must(outs.every((o) => o.ok), `a publish failed: ${outs.map(said).join(' | ')}`);
  const list = await versions(h, wf.id);
  must(JSON.stringify(list.versions.map((v) => v.number)) === '[2,1]' && list.live === 2, `versions after two publishes at once: ${JSON.stringify(list)}`);
}
