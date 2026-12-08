// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes, randomUUID } from 'node:crypto';
import { createCodeRuntime } from '@mados/code-runtime';
import { findProviderConnection } from '@mados/db';
import { createSignIn } from '@mados/networks';
import { postgresFileStore } from '@mados/records';
import { GIT_CALLBACK_PATH, REVIEW_PATHS, TRACK_PATHS, createSites } from '@mados/sites';
import { EDGE_SEAM, NO_EDGE, relayEdge, type EdgeProvider } from '@mados/edge';
import { GIT_PROVIDER } from '../fakes-git.ts';
import { harnessRelayLink } from '../relay-link.ts';
import { defineHarnessModule } from './define.ts';
import { signInConfirmation } from '../seed.ts';

export default defineHarnessModule({
  name: 'sites',
  after: ['records'],
  compose({ db, pools, now, fakes, runtime, options, onError, harness }) {
    const pairs = new Map<string, string>();
    const waiting = async (call: (tool: string, input: unknown) => Promise<Record<string, unknown>>, subAccountId: string | null): Promise<{ id: string; checkoutId: string }> => {
      const form = await call('sites.forms.create', { name: `Maker form ${randomUUID().slice(0, 8)}`, fields: [{ key: 'email', label: 'Email', type: 'email' }] });
      await call('sites.forms.update', { id: form['id'], publish: true });
      const made = { id: randomUUID(), checkoutId: randomUUID() };
      await pools.migrator.query(
        `INSERT INTO sites_form_checkouts (sub_account_id, account_id, id, form_id, checkout_id, answers, total, tax)
         SELECT s.id, s.account_id, $2, $3, $4, '{"email": "maker@example.com"}', '{"amountMicros": 20000000, "currency": "USD"}', '{"amountMicros": 0, "currency": "USD"}' FROM sub_accounts s WHERE s.id = $1`,
        [subAccountId, made.id, form['id'], made.checkoutId],
      );
      pairs.set(made.id, made.checkoutId);
      pairs.set(made.checkoutId, made.id);
      return made;
    };
    const codeRuntime = createCodeRuntime({ network: fakes.http });
    const webinars = new Map<string, string>();
    const webinar = async (call: (tool: string, input: unknown) => Promise<Record<string, unknown>>): Promise<{ webinarId: string; sessionId: string }> => {
      const made = await call('sites.webinars.create', { name: `Maker webinar ${randomUUID().slice(0, 8)}`, sessions: [{ startsAt: new Date(now() + 7 * 86_400_000).toISOString(), recurrence: null, mode: 'live' }] });
      const webinarId = String(made['webinarId']);
      const sessionId = String((made['sessions'] as { id: string }[])[0]?.id);
      webinars.set(webinarId, sessionId);
      webinars.set(sessionId, webinarId);
      return { webinarId, sessionId };
    };
    const pages = new Map<string, string>();
    const studioRun = async (call: (tool: string, input: unknown) => Promise<Record<string, unknown>>): Promise<{ projectId: string; runId: string }> => {
      const project = await call('sites.projects.create', { type: 'website', name: `Harbour Lane Dental ${Date.now().toString(36)}` });
      const pageId = (project['pages'] as { id: string }[] | undefined)?.[0]?.id;
      const asked = await call('sites.studio.ask', { projectId: project['id'], pageId, version: project['version'], request: 'Build the home page for Harbour Lane Dental, a family dentist' });
      const run = asked['run'] as { id?: string } | null;
      if (!run?.id) throw new Error(`the ask did not go on as a run: ${JSON.stringify(asked)}`);
      return { projectId: String(project['id']), runId: run.id };
    };
    const website = async (call: (tool: string, input: unknown) => Promise<Record<string, unknown>>): Promise<{ projectId: string; pageId: string }> => {
      const made = await call('sites.projects.create', { type: 'website', name: `Maker site ${randomUUID().slice(0, 8)}` });
      const projectId = String(made['id']);
      const pageId = String((made['pages'] as { id: string }[])[0]?.id);
      pages.set(projectId, pageId);
      pages.set(pageId, projectId);
      return { projectId, pageId };
    };
    const livePages = new Map<string, string>();
    const liveSite = async (call: (tool: string, input: unknown) => Promise<Record<string, unknown>>): Promise<{ projectId: string; pageId: string }> => {
      const made = await website(call);
      await call('sites.projects.publish', { id: made.projectId });
      livePages.set(made.projectId, made.pageId);
      livePages.set(made.pageId, made.projectId);
      return made;
    };
    const gitSignIn = createSignIn({ key: randomBytes(32), hookBase: 'https://hooks.mados.test', now, purpose: 'git', path: GIT_CALLBACK_PATH, confirmation: signInConfirmation(pools.migrator) });
    function throughRelay(): EdgeProvider {
      fakes.relay.serve(EDGE_SEAM, fakes.edge.provider);
      const link = harnessRelayLink({ pools, fakes, options, onError, now });
      const viaRelay = relayEdge(fakes.relay.connector, () => {
        const standing = link.standingNow();
        return standing?.edge && standing.seams.includes(EDGE_SEAM.name) ? { installId: standing.installId, target: standing.edge.target } : null;
      });
      return new Proxy(NO_EDGE, { get: (target, name) => Reflect.get(viaRelay.target?.() === null ? target : viaRelay, name) as unknown });
    }
    const sites = createSites({
      ...(options.turnstile ? { turnstile: options.turnstile } : {}),
      db,
      pools,
      now,
      codeRuntime,
      network: fakes.http,
      edge: options.relay?.edge ? throughRelay() : fakes.edge.provider,
      dns: (type, name) => fakes.dns.lookup(type, name),
      ...(options.sites?.redirectAddress === null ? {} : { redirectAddress: options.sites?.redirectAddress ?? '192.0.2.80' }),
      files: postgresFileStore(pools.migrator),
      runtime,
      rooms: fakes.roomsProvider,
      roomsUrl: 'wss://rooms.harness.example',
      git: { name: GIT_PROVIDER, provider: fakes.git.provider },
      findConnection: (provider, ref) => findProviderConnection(pools.app, provider, ref),
      gitSignIn,
    });
    const { sites: published, previews, editors, forms, domains } = sites.hosts;
    return {
      tools: sites.tools,
      undoTargets: sites.undoTargets,
      undoStateReaders: {
        'sites.tracking.update': async (session) => {
          const settings = await session.driver('rest').call('sites.tracking.settings.get', {});
          if (!settings.ok) throw new Error(`Cannot read tracking consent for Undo: ${settings.error.code}`);
          return (settings.data as { consent: unknown }).consent;
        },
      },
      fileOwners: sites.fileOwners,
      principals: { scopedCredentials: sites.scopedCredentials, sources: { apps: sites.principals.apps } },
      webhooks: { [GIT_PROVIDER]: 'sites.git.events.receive' },
      exampleFills: {
        'sites.schema.generate': async ({ call, fakes: given }) => {
          const project = await call('sites.projects.create', { type: 'website', name: `Schema ${Date.now().toString(36)}` });
          const pageId = (project['pages'] as { id: string }[] | undefined)?.[0]?.id;
          if (pageId === undefined) throw new Error(`the new website has no page: ${JSON.stringify(project)}`);
          const [question, answer] = ['Do you open on Sundays?', 'Yes, from 10 to 4.'];
          const body = [{ type: 'section', props: {}, children: [{ type: 'heading', props: { text: question } }, { type: 'text', props: { text: answer } }] }];
          await call('sites.pages.update', { projectId: project['id'], pageId, document: { format: 1, kind: 'web', body } });
          await harness().as('Owner of Harbor', { subAccount: null }).driver('rest').call('wallet.topups.create', { amount: { amountMicros: 1_000_000_000, currency: 'USD' } });
          const markup = { text: JSON.stringify({ '@context': 'https://schema.org', '@type': 'FAQPage', mainEntity: [{ '@type': 'Question', name: question, acceptedAnswer: { '@type': 'Answer', text: answer } }] }) };
          given.ai.answer([markup, markup]);
          return { projectId: project['id'], pageId, type: 'FAQPage' };
        },
        'sites.studio.ask': async ({ call, fakes: given }) => {
          const project = await call('sites.projects.create', { type: 'website', name: `Harbor Bakery ${Date.now().toString(36)}` });
          const pageId = (project['pages'] as { id: string }[] | undefined)?.[0]?.id;
          if (pageId === undefined) throw new Error(`the new website has no page: ${JSON.stringify(project)}`);
          await harness().as('Owner of Harbor', { subAccount: null }).driver('rest').call('wallet.topups.create', { amount: { amountMicros: 1_000_000_000, currency: 'USD' } });
          const section = { type: 'section', props: {}, children: [{ type: 'heading', props: { text: 'Open on Saturdays' } }] };
          const answer = { text: JSON.stringify({ reply: 'Added a section saying you open on Saturdays.', question: null, missing: [], edits: [{ op: 'insert', node: JSON.stringify(section) }] }) };
          given.ai.answer([answer]);
          return { projectId: project['id'], pageId, version: project['version'], request: 'Add a section saying we are open on Saturdays', picked: ['0'] };
        },
        'sites.studio.runs.get': async ({ call }) => studioRun(call),
        'sites.studio.runs.discard': async ({ call }) => studioRun(call),
        'sites.store.update': async ({ call }) => {
          const product = await call('payments.products.create', { name: `Maker product ${randomUUID().slice(0, 8)}`, prices: [{ amount: { amountMicros: 12_000_000, currency: 'USD' } }] });
          return { productIds: [String(product['id'])] };
        },
        'sites.git.connect': async ({ input, call }) => {
          const asked = await call('sites.git.approval', { projectId: input['projectId'], repository: input['repository'], branch: input['branch'] });
          const url = new URL(String(asked['url']));
          return { code: url.searchParams.get('code') ?? '', state: String(asked['state']) };
        },
      },
      routes: [
        { path: `${GIT_CALLBACK_PATH}/:network`, fetch: (request) => gitSignIn.callback(request) },
        { path: '*', host: (host) => published.matches(host), fetch: (request) => published.fetch(request) },
        { path: '*', host: (host) => previews.matches(host), fetch: (request) => previews.fetch(request) },
        { path: '*', host: (host) => editors.matches(host), fetch: (request) => editors.fetch(request) },
        { path: '*', host: (host) => forms.matches(host), fetch: (request) => forms.fetch(request) },
        { path: '*', host: (host) => fakes.edge.routes(host) || domains.matches(host), fetch: (request) => domains.fetch(request) },
        ...REVIEW_PATHS.map((path) => ({ path, fetch: (request: Request) => sites.reviews.fetch(request) })),
        ...TRACK_PATHS.map((path) => ({ path, fetch: (request: Request) => sites.tracking.fetch(request) })),
      ],
      makers: {
        'sites.store:project': async ({ call }) => String((await call('sites.projects.create', { type: 'store', name: `Maker store ${randomUUID().slice(0, 8)}` }))['id']),
        'sites.blog:project': async ({ call }) => String((await call('sites.projects.create', { type: 'blog', name: `Maker blog ${randomUUID().slice(0, 8)}` }))['id']),
        'sites.domains:domain': async ({ call, fakes: f }) => {
          const project = await call('sites.projects.create', { type: 'website', name: `Maker site ${randomUUID().slice(0, 8)}` });
          const added = await call('sites.domains.add', { projectId: project['id'], host: `www.m${randomUUID().slice(0, 12)}.example` });
          f.dns.publish(added['records'] as { type: string; host: string; value: string }[]);
          return String(added['id']);
        },
        'sites.submissions:submission': async ({ call, subAccountId }) => {
          const form = await call('sites.forms.create', { name: `Maker form ${randomUUID().slice(0, 8)}`, fields: [{ key: 'email', label: 'Email', type: 'email' }] });
          await call('sites.forms.update', { id: form['id'], publish: true });
          const email = `maker-${randomUUID().slice(0, 8)}@example.com`;
          const contact = await call('contacts.create', { firstName: 'Maker', email });
          const id = randomUUID();
          await pools.migrator.query(
            `INSERT INTO sites_submissions (sub_account_id, account_id, id, form_id, answers, status, contact_id)
             SELECT s.id, s.account_id, $2, $3, jsonb_build_object('email', $4::text), 'finished', $5 FROM sub_accounts s WHERE s.id = $1`,
            [subAccountId, id, form['id'], email, contact['id']],
          );
          return id;
        },
        'sites.tracking:setup': async ({ call }) => {
          await call('sites.tracking.install', { hosts: [] });
          return '';
        },
        'sites.tracking.secret:setup': async ({ call }) => {
          await call('sites.tracking.install', { hosts: [] });
          return '';
        },
        'sites.tracking.events:event': async ({ call, subAccountId }) => {
          const contact = await call('contacts.create', { firstName: 'Maker', email: `maker-${randomUUID().slice(0, 8)}@example.com` });
          const id = randomUUID();
          await pools.migrator.query(
            `INSERT INTO sites_visits (sub_account_id, account_id, id, host, path, kind, at, visit_id, contact_id, source, device, browser, event_name, properties, event_key)
             SELECT s.id, s.account_id, $2, 'shop.example.com', '/pricing', 'event', now(), $2, $3, 'direct', 'desktop', 'chrome', 'Pricing viewed', '{"plan":"pro"}'::jsonb, $4 FROM sub_accounts s WHERE s.id = $1`,
            [subAccountId, id, contact['id'], randomUUID().replaceAll('-', '')],
          );
          return id;
        },
        'sites.generations:generation': async ({ subAccountId }) => {
          const id = randomUUID();
          const state = { type: 'website', prompt: 'A maker draft', count: 1, brand: {}, host: null, business: 'Maker draft', calendar: null, plan: null, drafts: [], reviewed: [], images: {}, pictured: [], done: 0, projectId: null };
          await pools.migrator.query(
            `INSERT INTO sites_generations (sub_account_id, account_id, id, status, name, state, error, created_at, updated_at)
             SELECT s.id, s.account_id, $2, 'failed', 'Maker draft', $3::jsonb, 'It stopped planning the pages: the AI could not answer.', now(), now() FROM sub_accounts s WHERE s.id = $1`,
            [subAccountId, id, JSON.stringify(state)],
          );
          return id;
        },
        'sites.blocks:project': async ({ call, made }) => pages.get(String(made['pageId'])) ?? (await website(call)).projectId,
        'sites.blocks:page': async ({ call, made }) => pages.get(String(made['projectId'])) ?? (await website(call)).pageId,
        'sites.split-tests:project': async ({ call, made }) => livePages.get(String(made['pageId'])) ?? (await liveSite(call)).projectId,
        'sites.split-tests:page': async ({ call, made }) => livePages.get(String(made['projectId'])) ?? (await liveSite(call)).pageId,
        'sites.webinars.sessions:webinar': async ({ call }) => (await webinar(call)).webinarId,
        'sites.webinars.live:webinar': async ({ call, made }) => webinars.get(String(made['sessionId'])) ?? (await webinar(call)).webinarId,
        'sites.webinars.live:session': async ({ call, made }) => webinars.get(String(made['webinarId'])) ?? (await webinar(call)).sessionId,
        'sites.submissions.payment:submission': async ({ call, subAccountId, made }) => pairs.get(String(made['checkoutId'])) ?? (await waiting(call, subAccountId)).id,
        'sites.submissions.payment:checkout': async ({ call, subAccountId, made }) => pairs.get(String(made['submissionId'])) ?? (await waiting(call, subAccountId)).checkoutId,
      },
      close: () => codeRuntime.close(),
    };
  },
});
