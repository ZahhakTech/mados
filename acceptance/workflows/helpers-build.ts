// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import * as E from '../contracts/email.ts';
import type { Out } from '../contracts/shared.ts';
import { CAST_SENDER, SENDER_TOOLS, sender } from '../_support/email.ts';
import { ACCOUNT_TOOLS, channelAccount } from '../_support/messaging.ts';
import { ADMIN, C, W, addTag, done, draft, get, key, manual, publish, rest, save, type As, type Definition, type Step, type Workflow } from '../_support/workflows.ts';

export const SMS_TOOLS = [...ACCOUNT_TOOLS] as const;

export async function smsFrom(h: Harness, expect: Expect, body: string, id = key('sms'), from = 'Acme main number'): Promise<Step> {
  const account = await channelAccount(h, expect, from);
  return { id, kind: 'send', channel: 'sms', channelAccountId: account.id, body };
}

export const EMAIL_TOOLS = [...SENDER_TOOLS] as const;

export async function emailFrom(h: Harness, expect: Expect, subject: string, body: string, id = key('email'), extra: Partial<Step> = {}): Promise<Step> {
  await sender(h, expect);
  return { id, kind: 'send', channel: 'email', from: CAST_SENDER, subject, body, ...extra } as Step;
}

export const TEMPLATE_TOOLS = ['email-templates.create'] as const;

export async function template(h: Harness, expect: Expect, name: string, text = 'Welcome to Acme'): Promise<Out<typeof E.TemplateCreate>> {
  return done(expect, rest(h, ADMIN), E.TemplateCreate, { name, subject: name, document: [{ type: 'text', props: { text } }] }, `adding the email template '${name}'`);
}

export async function versions(h: Harness, expect: Expect, name: string, n: number, as: As = {}): Promise<{ workflow: Workflow; steps: Step[][] }> {
  const steps: Step[][] = [];
  const all: Step[] = [];
  let workflow = await draft(h, expect, name, undefined, as);
  for (let i = 1; i <= n; i++) {
    all.push(addTag(`v${i}`, `v${i}`));
    steps.push([...all]);
    workflow = await save(h, expect, workflow.id, manual([...all]), as);
    workflow = (await publish(h, expect, workflow.id, as)).workflow;
  }
  return { workflow, steps };
}

export function tagsOf(definition: { steps: unknown[] }): string[] {
  return definition.steps.flatMap((step) => {
    const s = step as { kind?: string; tags?: string[] };
    return s.kind === 'tags' ? (s.tags ?? []) : [];
  });
}

export async function versionOf(h: Harness, expect: Expect, workflowId: string, number: number, who = 'Sam'): Promise<Out<typeof W.VersionGet>> {
  return done(expect, rest(h, who), W.VersionGet, { workflowId, number }, `reading version ${number}`);
}

const ID_KEYS = new Set(['id', 'next', 'start', 'target', 'nearStepId', 'stepId', 'triggerId', 'workflowId', 'name', 'exportedAt']);

export function withoutIds(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutIds);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([k]) => !ID_KEYS.has(k))
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, withoutIds(v)]),
    );
  }
  return value;
}

export function shapeOf(definition: { steps: unknown[]; triggers?: unknown[] }): unknown {
  return { triggers: withoutIds(definition.triggers ?? []), steps: withoutIds(definition.steps) };
}

export function parse(file: string): Record<string, unknown> & { steps: unknown[]; triggers: unknown[] } {
  return JSON.parse(file) as Record<string, unknown> & { steps: unknown[]; triggers: unknown[] };
}

const folders = new WeakMap<Harness, Map<string, string>>();

export async function folder(h: Harness, expect: Expect, path: readonly string[], who = 'Sam'): Promise<string> {
  let known = folders.get(h);
  if (!known) folders.set(h, (known = new Map()));
  let parentId: string | undefined;
  for (let i = 0; i < path.length; i++) {
    const full = path.slice(0, i + 1).join(' / ');
    let id = known.get(full);
    if (!id) {
      const made = await done(expect, rest(h, who), W.FolderCreate, { name: path[i] ?? '', ...(parentId ? { parentId } : {}) }, `creating the folder ${full}`);
      id = made.id;
      known.set(full, id);
    }
    parentId = id;
  }
  if (!parentId) throw new Error('a folder needs a name');
  return parentId;
}

export function forgetFolders(h: Harness): void {
  folders.delete(h);
}

export async function tagger(h: Harness, expect: Expect, name: string, tag = 'nurtured', as: As = {}): Promise<Workflow> {
  const made = await draft(h, expect, name, manual([addTag(tag)]), as);
  return (await publish(h, expect, made.id, as)).workflow;
}

export async function tagNames(h: Harness, expect: Expect, contactId: string): Promise<string[]> {
  const contact = await done(expect, rest(h, 'Owner of Harbor'), C.ContactGet, { id: contactId }, 'reading the Contact');
  return contact.tags.map((t) => t.name).sort();
}

export async function retext(h: Harness, expect: Expect, id: string, text: string): Promise<Out<typeof E.TemplateUpdate>> {
  return done(expect, rest(h, ADMIN), E.TemplateUpdate, { id, document: [{ type: 'text', props: { text } }] }, 'editing the template');
}

export async function draftOf(h: Harness, expect: Expect, id: string, who = 'Sam'): Promise<Workflow['draft']> {
  return (await get(h, expect, id, who)).draft;
}

export type { Definition };
export * from '../_support/workflows.ts';

export const TRIGGERS = W.TRIGGERS;
