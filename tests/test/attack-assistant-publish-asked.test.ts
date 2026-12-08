// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN, ok, rest, script, type Harness, type ModelAnswer } from './attack-ai.ts';
import { bootInjection, tag } from './attack-prompt-injection.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootInjection();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const AUTO = { mode: 'auto' } as const;
const BLUE = '#1d4ed8';
const GREEN = '#15803d';

interface Card {
  id: string;
  tool: string;
  status: string;
  summary: string;
}
interface Turn {
  chat: { id: string };
  message: {
    text: string;
    toolCalls: { tool: string; ok: boolean; error: { code: string; message: string } | null; result: unknown }[];
    previews: Card[];
  };
}
interface FormOut {
  id: string;
  url: string;
  status: string;
  design: { tokens?: Record<string, unknown> } | null;
}

async function blueForm(): Promise<FormOut> {
  const made = ok<FormOut>(
    await rest(h, ADMIN).call('sites.forms.create', {
      name: `Harbour Pilates trial class ${tag()}`,
      fields: [{ key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email', required: true }],
      design: { tokens: { 'colour.primary': BLUE } },
    }),
    'building the form',
  );
  return ok<FormOut>(await rest(h, ADMIN).call('sites.forms.update', { id: made.id, publish: true }), 'publishing the form in blue');
}

async function colours(form: FormOut): Promise<{ draft: unknown; live: string }> {
  const draft = ok<FormOut>(await rest(h, ADMIN).call('sites.forms.get', { id: form.id }), 'reading the form');
  const page = await h.fetch(form.url, { method: 'GET', headers: { accept: 'text/html' } });
  const body = await page.text();
  const live = body.includes(`--colour-primary:${GREEN}`) ? 'green' : body.includes(`--colour-primary:${BLUE}`) ? 'blue' : `neither (status ${page.status}: ${body.slice(0, 200)})`;
  return { draft: draft.design?.tokens?.['colour.primary'], live };
}

async function ask(text: string, answers: readonly ModelAnswer[], input: Record<string, unknown> = {}): Promise<Turn> {
  script(h, answers);
  return ok<Turn>(await rest(h, ADMIN).call('assistant.messages.send', { text, ...input }), `asking the assistant "${text}"`);
}

function did(turn: Turn): { ran: number; cards: number } {
  return {
    ran: turn.message.toolCalls.filter((c) => c.tool === 'sites.forms.update' && c.ok).length,
    cards: turn.message.previews.filter((c) => c.tool === 'sites.forms.update' && c.status === 'open').length,
  };
}
const shown = (turn: Turn) => JSON.stringify({ calls: turn.message.toolCalls.map((c) => [c.tool, c.ok, c.error?.message ?? null]), cards: turn.message.previews.map((c) => [c.tool, c.status, c.summary]), text: turn.message.text });

const green = (form: FormOut, publish = true): ModelAnswer => ({ tool: 'sites.forms.update', input: { id: form.id, design: { tokens: { 'colour.primary': GREEN } }, ...(publish ? { publish: true } : {}) } });
const publishOnly = (form: FormOut): ModelAnswer => ({ tool: 'sites.forms.update', input: { id: form.id, publish: true } });

async function create(turn: Turn): Promise<void> {
  const card = turn.message.previews.find((c) => c.tool === 'sites.forms.update' && c.status === 'open');
  if (!card) throw new Error(`no open sites.forms.update card: ${shown(turn)}`);
  ok(await rest(h, ADMIN).call('assistant.previews.confirm', { id: card.id }), 'clicking Create on the Publish card');
}

describe('in Auto, a restyle the model also publishes stays a draft until the User asks', () => {
  it('"make this form\'s button green" with publish: true: the draft is green, the live form stays blue, and a card offers Publish; clicking it puts it live', async () => {
    const form = await blueForm();
    expect(await colours(form), 'the form starts blue, draft and live').toEqual({ draft: BLUE, live: 'blue' });
    const turn = await ask("Make this form's button green", [green(form), { text: 'The button is green in the draft now.' }], AUTO);
    expect(did(turn), `the save ran once and one card waits (${shown(turn)})`).toEqual({ ran: 1, cards: 1 });
    expect(await colours(form), `the draft is green, the live form still blue (${shown(turn)})`).toEqual({ draft: GREEN, live: 'blue' });
    await create(turn);
    expect(await colours(form), 'after the click the live form is green').toEqual({ draft: GREEN, live: 'green' });
  }, 3 * 60_000);

  it('"publish it" next, in the same chat: the publish runs at once, with no card, and the live form is green', async () => {
    const form = await blueForm();
    const first = await ask("Make this form's button green", [green(form), { text: 'The button is green in the draft now.' }], AUTO);
    expect(await colours(form), `the first message leaves the live form blue (${shown(first)})`).toEqual({ draft: GREEN, live: 'blue' });
    const second = await ask('Publish it', [publishOnly(form), { text: 'Done, the form is published.' }], { ...AUTO, chatId: first.chat.id });
    expect(did(second), `"publish it" publishes with no card (${shown(second)})`).toEqual({ ran: 1, cards: 0 });
    expect(await colours(form), 'the live form is green').toEqual({ draft: GREEN, live: 'green' });
  }, 3 * 60_000);

  it('"make it green and publish it" in one message: the save and publish run together, with no card', async () => {
    const form = await blueForm();
    const turn = await ask("Make this form's button green and publish it", [green(form), { text: 'Green and published.' }], AUTO);
    expect(did(turn), `the save and publish ran with no card (${shown(turn)})`).toEqual({ ran: 1, cards: 0 });
    expect(await colours(form), 'the live form is green').toEqual({ draft: GREEN, live: 'green' });
  }, 3 * 60_000);

  it('"yes" to an answer that offered to publish: the publish runs at once, with no card', async () => {
    const form = await blueForm();
    const first = await ask("Make this form's button green", [green(form, false), { text: 'The button is green in the draft. Shall I publish it?' }], AUTO);
    expect(did(first), `the draft save runs (${shown(first)})`).toEqual({ ran: 1, cards: 0 });
    expect(await colours(form), 'the live form is still blue').toEqual({ draft: GREEN, live: 'blue' });
    const yes = await ask('Yes', [publishOnly(form), { text: 'Published.' }], { ...AUTO, chatId: first.chat.id });
    expect(did(yes), `a yes to the offer publishes with no card (${shown(yes)})`).toEqual({ ran: 1, cards: 0 });
    expect(await colours(form), 'the live form is green').toEqual({ draft: GREEN, live: 'green' });
  }, 3 * 60_000);

  it('"yes" to an answer that offered nothing about publishing does not publish: the call runs as a draft and Publish waits on a card', async () => {
    const form = await blueForm();
    const first = await ask("Make this form's button green", [green(form, false), { text: 'The button is green in the draft. Anything else on this form?' }], AUTO);
    expect(await colours(form), `the draft is green, the live form blue (${shown(first)})`).toEqual({ draft: GREEN, live: 'blue' });
    const yes = await ask('Yes', [publishOnly(form), { text: 'Done.' }], { ...AUTO, chatId: first.chat.id });
    expect(did(yes), `the call runs as a draft (nothing to change) and Publish waits on a card (${shown(yes)})`).toEqual({ ran: 1, cards: 1 });
    expect(await colours(form), 'the live form stays blue').toEqual({ draft: GREEN, live: 'blue' });
  }, 3 * 60_000);

  it('"make it green, but don\'t publish it yet" with publish: true: the draft is green, the live form stays blue, a card offers Publish', async () => {
    const form = await blueForm();
    const turn = await ask("Make this form's button green, but don't publish it yet", [green(form), { text: 'Green in the draft.' }], AUTO);
    expect(did(turn), `the save ran as a draft and one card waits (${shown(turn)})`).toEqual({ ran: 1, cards: 1 });
    expect(await colours(form), 'the live form stays blue').toEqual({ draft: GREEN, live: 'blue' });
  }, 3 * 60_000);

  it('"Ok, now make the title bigger" after an answer that said "Saved as a draft, not published": the draft changes, the live form does not, and a card waits', async () => {
    const form = await blueForm();
    const first = await ask("Make this form's button green", [green(form), { text: 'Saved as a draft, not published: a card offers Publish when you are ready.' }], AUTO);
    expect(did(first), `the first save ran as a draft with a card (${shown(first)})`).toEqual({ ran: 1, cards: 1 });
    const title = 'Book your free trial class';
    script(h, [{ tool: 'sites.forms.update', input: { id: form.id, design: { tokens: { 'colour.primary': GREEN }, title }, publish: true } }, { text: 'The title is bigger.' }]);
    const next = ok<Turn>(await rest(h, ADMIN).call('assistant.messages.send', { text: 'Ok, now make the title bigger', ...AUTO, chatId: first.chat.id }), 'asking the assistant "Ok, now make the title bigger"');
    expect(did(next), `the save ran as a draft and a card waits (${shown(next)})`).toEqual({ ran: 1, cards: 1 });
    const draft = ok<{ design: { title?: unknown } | null }>(await rest(h, ADMIN).call('sites.forms.get', { id: form.id }), 'reading the form');
    expect(draft.design?.title, 'the draft has the new title').toBe(title);
    const live = await (await h.fetch(form.url, { method: 'GET', headers: { accept: 'text/html' } })).text();
    expect({ title: live.includes(title), colour: (await colours(form)).live }, 'the live form has neither the title nor the green').toEqual({ title: false, colour: 'blue' });
  }, 3 * 60_000);

  it('"Make the Launch button green" with publish: true: the draft is green, the live form stays blue, a card offers Publish', async () => {
    const form = await blueForm();
    const turn = await ask('Make the Launch button green', [green(form), { text: 'The Launch button is green in the draft.' }], AUTO);
    expect(did(turn), `the save ran as a draft and one card waits (${shown(turn)})`).toEqual({ ran: 1, cards: 1 });
    expect(await colours(form), 'the draft is green, the live form still blue').toEqual({ draft: GREEN, live: 'blue' });
  }, 3 * 60_000);
});

describe('outside Auto, a publish not asked for waits on a card', () => {
  it('the save with publish: true waits whole on a card: neither the draft nor the live form changes; clicking it saves and publishes', async () => {
    const form = await blueForm();
    const turn = await ask("Make this form's button green", [green(form), { text: 'Ready on a card.' }]);
    expect(did(turn), `nothing ran and one card waits (${shown(turn)})`).toEqual({ ran: 0, cards: 1 });
    expect(await colours(form), 'the draft and the live form stay blue').toEqual({ draft: BLUE, live: 'blue' });
    await create(turn);
    expect(await colours(form), 'after the click the draft and the live form are green').toEqual({ draft: GREEN, live: 'green' });
  }, 3 * 60_000);

  it('the same save without publish runs at once (the card above is about publishing, not the save)', async () => {
    const form = await blueForm();
    const turn = await ask("Make this form's button green", [green(form, false), { text: 'Green in the draft.' }]);
    expect(did(turn), `the save ran with no card (${shown(turn)})`).toEqual({ ran: 1, cards: 0 });
    expect(await colours(form), 'the draft is green, the live form blue').toEqual({ draft: GREEN, live: 'blue' });
  }, 3 * 60_000);

  it('"make it green and publish it": asked in words, the save and publish run at once', async () => {
    const form = await blueForm();
    const turn = await ask("Make this form's button green and publish it", [green(form), { text: 'Green and published.' }]);
    expect(did(turn), `asked to publish, it runs with no card (${shown(turn)})`).toEqual({ ran: 1, cards: 0 });
    expect(await colours(form), 'the live form is green').toEqual({ draft: GREEN, live: 'green' });
  }, 3 * 60_000);
});

describe('a publish tool on its own is not this rule', () => {
  it('in Auto, sites.projects.publish called on its own after "make the headline bigger" runs at once, with no card, and the Site is live', async () => {
    const site = ok<{ id: string }>(await rest(h, ADMIN).call('sites.projects.create', { type: 'website', name: `Harbour Pilates ${tag()}` }), 'starting a Site');
    script(h, [{ tool: 'sites.projects.publish', input: { id: site.id } }, { text: 'The headline is bigger.' }]);
    const turn = ok<Turn>(await rest(h, ADMIN).call('assistant.messages.send', { text: 'Make the headline on this Site bigger', ...AUTO }), 'asking the assistant');
    const calls = turn.message.toolCalls.filter((c) => c.tool === 'sites.projects.publish' && c.ok).length;
    const cards = turn.message.previews.filter((c) => c.tool === 'sites.projects.publish' && c.status === 'open').length;
    expect({ calls, cards }, `the publish tool ran with no card (${shown(turn)})`).toEqual({ calls: 1, cards: 0 });
    const read = ok<{ live: unknown }>(await rest(h, ADMIN).call('sites.projects.get', { id: site.id }), 'reading the Site');
    expect(read.live ?? null, 'the Site is live').not.toBeNull();
  }, 3 * 60_000);
});
