// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { ADMIN, BIRCH_ADMIN, M, REVIEWS, asLacking, call, done, entries, fifteenMinutes, mentions, refused, rest, reviewByBody, reviewsOf } from './helpers.ts';

const GUIDE = 'local-guide';
const BASE = ['review-sources.list', 'reviews.list', 'review-sources.get'];

const STEPS = ['ac7', 'ac8', 'ac9', 'ac10', 'ac11', 'ac12', 'ac13', 'ac14', 'ac15', 'ac16', 'ac17', 'ac18', 'ac19', 'ac20', 'ac21', 'ac22', 'ac23', 'ac24', 'ac25', 'ac26', 'ac27', 'ac28', 'ac29', 'ac30', 'ac31'];
export const uses: BindingFile['uses'] = Object.fromEntries(STEPS.map((step) => [`reputation.source.connect.${step}`, BASE]));

type H = Parameters<typeof rest>[0];
type E = Parameters<typeof done>[0];
type D = ReturnType<typeof rest>;

const guide = (h: H) => h.fakes.marketing.guide;
const acme = (h: H) => rest(h, ADMIN);
const birch = (h: H) => rest(h, BIRCH_ADMIN, 'Birch');
const listed = async (h: H, expect: E, d: D = acme(h)) => (await done(expect, d, M.SourceList, {}, 'listing review sites')).sources;

const spot = (h: H, name: string) => guide(h).profile({ name, reviews: [{ rating: 5, body: `${name}: lovely, we will be back.`, author: 'Priya Nair' }] }).ref;

async function linkOf(h: H, expect: E, d: D = acme(h)): Promise<string> {
  const out = await done(expect, d, M.SourceConnect, { site: GUIDE }, 'asking for the sign-in link');
  const url = out.signInUrl ?? '';
  expect.ok(out.source === null && out.sources.length === 0 && out.pending === null && url.startsWith('https://') && new URL(url).searchParams.get('state'), `no code answers the site's link, carrying a state, and connects nothing (${JSON.stringify(out)})`);
  return url;
}

async function signedIn(h: H, expect: E, locations: readonly string[], options: { leftOut?: readonly { ref: string; why: string }[]; rights?: readonly string[]; d?: D } = {}) {
  const url = await linkOf(h, expect, options.d);
  return guide(h).approveSignIn(url, { locations, ...(options.leftOut ? { leftOut: options.leftOut } : {}), ...(options.rights ? { rights: options.rights } : {}) });
}

async function connectedOne(h: H, expect: E, name: string, d: D = acme(h)) {
  const ref = spot(h, name);
  const { code, state } = await signedIn(h, expect, [ref], { d });
  const out = await done(expect, d, M.SourceConnect, { site: GUIDE, code, state }, `connecting ${name}`);
  if (!out.source) throw new Error(`connecting ${name} answered no source: ${JSON.stringify(out)}`);
  return { source: out.source, ref, out };
}

async function waiting(h: H, expect: E, names: readonly string[], options: { leftOut?: readonly { ref: string; why: string }[]; d?: D } = {}) {
  const refs = names.map((name) => spot(h, name));
  const d = options.d ?? acme(h);
  const { code, state } = await signedIn(h, expect, refs, options);
  const out = await done(expect, d, M.SourceConnect, { site: GUIDE, code, state }, 'finishing a sign-in that reaches several locations');
  if (out.pending === null) throw new Error(`the sign-in answered no pending: ${JSON.stringify(out)}`);
  return { refs, pending: out.pending, out };
}

const choose = (d: D, pending: string, refs: readonly string[]) => call(d, M.SourceConnect, { site: GUIDE, pending, refs: [...refs] });

async function connectedSeveral(h: H, expect: E, names: readonly string[], d: D = acme(h)) {
  const { refs, pending } = await waiting(h, expect, names, { d });
  const out = await done(expect, d, M.SourceConnect, { site: GUIDE, pending, refs }, `connecting ${names.join(' and ')}`);
  const sources = names.map((name) => {
    const source = out.sources.find((s) => s.name === name);
    if (!source) throw new Error(`${name} is not among the sources connected: ${JSON.stringify(out.sources)}`);
    return source;
  });
  return { refs, sources, out };
}

const ids = (sources: readonly { id: string }[]) => sources.map((s) => s.id).sort();

export default {
  'reputation.source.connect.ac7': async ({ h, expect }) => {
    const first = await linkOf(h, expect);
    const second = await linkOf(h, expect);
    expect.ok(first !== second, `each ask answers a link of its own (${first} twice)`);
    const ref = spot(h, 'Acme Bakery Riverside');
    const { code, state } = guide(h).approveSignIn(second, { locations: [ref] });
    const out = await done(expect, acme(h), M.SourceConnect, { site: GUIDE, code, state }, 'finishing the sign-in with its code and state');
    expect.ok(out.source !== null && out.source.status === 'connected' && out.source.name === 'Acme Bakery Riverside' && out.source.site === GUIDE, `the location is connected (${JSON.stringify(out.source)})`);
    expect.equal([ids(out.sources), out.imported, out.choices, out.leftOut, out.notConnected, out.pending], [ids(out.source ? [out.source] : []), 1, [], [], [], null], 'it is the one source answered, its review brought in, with nothing to choose');
    const reviews = await reviewsOf(h, expect, { sourceId: out.source?.id ?? '' });
    expect.equal(reviews.map((r) => r.body), ['Acme Bakery Riverside: lovely, we will be back.'], "its review is in Acme's list");
  },

  'reputation.source.connect.ac8': async ({ h, expect }) => {
    const before = ids(await listed(h, expect));
    const ref = spot(h, 'Acme Bakery Old Town');
    const { code } = await signedIn(h, expect, [ref]);
    const message = refused(expect, await call(acme(h), M.SourceConnect, { site: GUIDE, code }), 'invalid_input', 'finishing with the code and no state', 'state');
    mentions(expect, message, ['state', 'again'], 'the refusal says to start again from the link');
    const other = await signedIn(h, expect, [ref]);
    refused(expect, await call(acme(h), M.SourceConnect, { site: GUIDE, code: other.code, state: 'lg-state-0f3a9c5512de77aa41b06c2e' }), 'invalid_input', 'finishing with a state the site never gave', 'state');
    expect.equal(ids(await listed(h, expect)), before, 'nothing is connected');
  },

  'reputation.source.connect.ac9': async ({ h, expect }) => {
    const ref = spot(h, 'Acme Bakery Harbour');
    const url = await linkOf(h, expect);
    const first = guide(h).approveSignIn(url, { locations: [ref] });
    await done(expect, acme(h), M.SourceConnect, { site: GUIDE, code: first.code, state: first.state }, 'connecting through the link');
    const before = ids(await listed(h, expect));
    const again = guide(h).approveSignIn(url, { locations: [spot(h, 'Acme Bakery Station')] });
    refused(expect, await call(acme(h), M.SourceConnect, { site: GUIDE, code: again.code, state: again.state }), 'invalid_input', 'finishing a second sign-in with the same link', 'state');
    expect.equal(ids(await listed(h, expect)), before, 'no second site is connected');
  },

  'reputation.source.connect.ac10': async ({ h, expect }) => {
    const before = [ids(await listed(h, expect)), ids(await listed(h, expect, birch(h)))];
    const ref = spot(h, 'Birch Cycles Canal Street');
    const { code, state } = await signedIn(h, expect, [ref], { d: birch(h) });
    refused(expect, await call(acme(h), M.SourceConnect, { site: GUIDE, code, state }), 'invalid_input', "Acme finishing with the state of Birch's link", 'state');
    expect.equal([ids(await listed(h, expect)), ids(await listed(h, expect, birch(h)))], before, 'nothing is connected in Acme or in Birch');
  },

  'reputation.source.connect.ac11': async ({ h, expect }) => {
    const before = ids(await listed(h, expect));
    const { code, state } = await signedIn(h, expect, [spot(h, 'Acme Bakery Market Square')]);
    guide(h).expireState(state);
    const message = refused(expect, await call(acme(h), M.SourceConnect, { site: GUIDE, code, state }), 'invalid_input', 'finishing after the site ended the state', 'state');
    mentions(expect, message, ['state', 'again'], 'the refusal says to start again from the link');
    expect.equal(ids(await listed(h, expect)), before, 'nothing is connected');
  },

  'reputation.source.connect.ac12': async ({ h, expect }) => {
    const before = ids(await listed(h, expect));
    const live = guide(h).live();
    const unverified = spot(h, 'Acme Bakery Airport');
    const { refs, pending, out } = await waiting(h, expect, ['Acme Bakery North', 'Acme Bakery South', 'Acme Bakery West'], { leftOut: [{ ref: unverified, why: 'The profile is not verified.' }] });
    expect.equal([out.source, out.sources, out.imported, out.notConnected], [null, [], 0, []], 'no source is answered');
    expect.equal(
      [...out.choices].sort((a, b) => a.name.localeCompare(b.name)),
      [{ ref: refs[0], name: 'Acme Bakery North' }, { ref: refs[1], name: 'Acme Bakery South' }, { ref: refs[2], name: 'Acme Bakery West' }],
      'the choices are the three locations, each with its ref and name',
    );
    expect.equal(out.leftOut, [{ name: 'Acme Bakery Airport', why: 'The profile is not verified.' }], 'the location that cannot be connected is named with why');
    expect.ok(pending.length > 0, 'a pending is answered for the choice');
    expect.equal([ids(await listed(h, expect)), guide(h).live()], [before, live], 'nothing is connected, and the site holds no live token of ours for it');
  },

  'reputation.source.connect.ac13': async ({ h, expect }) => {
    const before = await listed(h, expect);
    const live = guide(h).live();
    const { refs, pending } = await waiting(h, expect, ['Acme Deli Kingsway', 'Acme Deli Parkside', 'Acme Deli Quay']);
    const [kingsway, parkside] = refs;
    if (kingsway === undefined || parkside === undefined) throw new Error('the site made no locations');
    const out = await done(expect, acme(h), M.SourceConnect, { site: GUIDE, pending, refs: [kingsway, parkside] }, 'choosing two of the three locations');
    expect.equal(out.sources.map((s) => [s.name, s.status, s.site]).sort(), [['Acme Deli Kingsway', 'connected', GUIDE], ['Acme Deli Parkside', 'connected', GUIDE]], 'each chosen location is a connected source of its own');
    expect.equal([out.source?.id, out.imported, out.notConnected, out.pending, out.choices], [out.sources[0]?.id, 2, [], null, []], 'the first is also answered as source, both reviews are brought in, and nothing waits');
    const now = await listed(h, expect);
    expect.equal(ids(now), ids([...before, ...out.sources]), 'the list holds the two and not the third');
    for (const source of out.sources) {
      const reviews = await reviewsOf(h, expect, { sourceId: source.id });
      expect.equal(reviews.map((r) => r.body), [`${source.name}: lovely, we will be back.`], `${source.name}'s review is in Acme's list`);
      const log = await entries(h, source.id);
      expect.ok(log.some((e) => e.principalKind === 'user' && e.principalId === h.world.user(ADMIN).id), `the Activity log records ${source.name} connected by the Admin`);
    }
    expect.equal([guide(h).live() - live, guide(h).liveTokens(kingsway), guide(h).liveTokens(parkside)], [1, 1, 1], 'the site gave one token, which reaches both');
  },

  'reputation.source.connect.ac14': async ({ h, expect }) => {
    const before = ids(await listed(h, expect));
    const { refs, pending } = await waiting(h, expect, ['Acme Cafe Elm Row', 'Acme Cafe Mill Lane']);
    const asked = guide(h).chooseCalls();
    refused(expect, await call(acme(h), M.SourceConnect, { site: GUIDE, pending }), 'invalid_input', 'a pending with no refs', 'refs');
    refused(expect, await call(acme(h), M.SourceConnect, { site: GUIDE, pending, refs: [] }), 'invalid_input', 'a pending with an empty list of refs', 'refs');
    const many = Array.from({ length: 26 }, (_, i) => `${GUIDE}-loc-${i + 1}`);
    refused(expect, await call(acme(h), M.SourceConnect, { site: GUIDE, pending, refs: many }), 'invalid_input', 'a pending with 26 refs', 'refs');
    expect.equal([guide(h).chooseCalls(), ids(await listed(h, expect))], [asked, before], 'the site was sent no choice and nothing is connected');
    const out = await done(expect, acme(h), M.SourceConnect, { site: GUIDE, pending, refs }, 'choosing both after the refusals');
    expect.equal(out.sources.length, 2, 'the pending still takes the choice');
  },

  'reputation.source.connect.ac15': async ({ h, expect }) => {
    const before = ids(await listed(h, expect));
    const message = refused(expect, await call(acme(h), M.SourceConnect, { site: REVIEWS, pending: 'lg-wait-5d2c81a9e04b7f36c1aa9e20', refs: ['fake-reviews-loc-1'] }), 'invalid_input', 'a pending for a site whose sign-in offers no choice', 'pending');
    mentions(expect, message, ['code'], 'the refusal says to connect it with its code');
    expect.equal(ids(await listed(h, expect)), before, 'nothing is connected');
  },

  'reputation.source.connect.ac16': async ({ h, expect }) => {
    const { refs, pending } = await waiting(h, expect, ['Acme Grill Bridge Road', 'Acme Grill Castle Hill']);
    const [bridge, castle] = refs;
    if (bridge === undefined || castle === undefined) throw new Error('the site made no locations');
    await done(expect, acme(h), M.SourceConnect, { site: GUIDE, pending, refs: [bridge] }, 'choosing one location');
    const before = ids(await listed(h, expect));
    const message = refused(expect, await choose(acme(h), pending, [castle]), 'invalid_input', 'using the pending a second time', 'pending');
    mentions(expect, message, ['refused the sign-in'], "the refusal passes on the site's own");
    expect.equal(ids(await listed(h, expect)), before, 'the other location is not connected');
  },

  'reputation.source.connect.ac17': async ({ h, expect }) => {
    const { refs, pending } = await waiting(h, expect, ['Acme Books Abbey Road', 'Acme Books Union Street']);
    const before = [ids(await listed(h, expect)), ids(await listed(h, expect, birch(h)))];
    refused(expect, await choose(birch(h), pending, refs), 'invalid_input', "Birch's Admin choosing with Acme's pending", 'pending');
    expect.equal([ids(await listed(h, expect)), ids(await listed(h, expect, birch(h)))], before, 'nothing is connected in Birch or in Acme');
  },

  'reputation.source.connect.ac18': async ({ h, expect }) => {
    const before = ids(await listed(h, expect));
    const unverified = spot(h, 'Acme Florist Depot');
    const stranger = spot(h, 'Northwind Florist High Street');
    const { refs, pending } = await waiting(h, expect, ['Acme Florist Green Lane', 'Acme Florist Rose Court'], { leftOut: [{ ref: unverified, why: 'The profile is not verified.' }] });
    const [green] = refs;
    if (green === undefined) throw new Error('the site made no locations');
    refused(expect, await choose(acme(h), pending, [green, stranger]), 'invalid_input', 'choosing a location the sign-in did not offer', 'pending');
    refused(expect, await choose(acme(h), pending, [unverified]), 'invalid_input', 'choosing the location that was left out', 'pending');
    const now = await listed(h, expect);
    expect.equal(ids(now), before, 'nothing is connected, the offered location chosen beside the other one included');
  },

  'reputation.source.connect.ac19': async ({ h, expect }) => {
    const before = ids(await listed(h, expect));
    const { refs, pending } = await waiting(h, expect, ['Acme Optics Lime Street', 'Acme Optics Fountain Square']);
    guide(h).expirePending(pending);
    const message = refused(expect, await choose(acme(h), pending, refs), 'invalid_input', 'choosing after the site ended the pending', 'pending');
    mentions(expect, message, ['refused the sign-in'], "the refusal passes on the site's own");
    expect.equal(ids(await listed(h, expect)), before, 'nothing is connected');
  },

  'reputation.source.connect.ac20': async ({ h, expect }) => {
    const before = await listed(h, expect);
    const { refs, pending } = await waiting(h, expect, ['Acme Motors Ring Road', 'Acme Motors Dock Street']);
    const [ring, dock] = refs;
    if (ring === undefined || dock === undefined) throw new Error('the site made no locations');
    guide(h).nextChoice({ omit: [dock] });
    const out = await done(expect, acme(h), M.SourceConnect, { site: GUIDE, pending, refs: [ring, dock] }, 'choosing two when the site answers one');
    expect.equal([out.sources.map((s) => s.name), out.notConnected], [['Acme Motors Ring Road'], [dock]], 'the answered location is the one source, and the other ref is named as not connected');
    expect.equal(ids(await listed(h, expect)), ids([...before, ...out.sources]), 'the list gains only that one');
  },

  'reputation.source.connect.ac21': async ({ h, expect }) => {
    const before = await listed(h, expect);
    const { refs, pending } = await waiting(h, expect, ['Acme Dental Park Avenue', 'Acme Dental Chapel Street']);
    const [park, chapel] = refs;
    if (park === undefined || chapel === undefined) throw new Error('the site made no locations');
    guide(h).nextChoice({ add: [chapel] });
    const out = await done(expect, acme(h), M.SourceConnect, { site: GUIDE, pending, refs: [park] }, 'choosing one when the site answers a second nobody chose');
    expect.equal([out.sources.map((s) => s.name), out.notConnected], [['Acme Dental Park Avenue'], []], 'only the chosen location is a source');
    const now = await listed(h, expect);
    expect.ok(ids(now).join() === ids([...before, ...out.sources]).join() && now.every((s) => s.name !== 'Acme Dental Chapel Street'), `the location nobody chose is no source (${JSON.stringify(now.map((s) => s.name))})`);
    expect.equal((await reviewsOf(h, expect, {})).filter((r) => r.body.startsWith('Acme Dental Chapel Street')), [], 'and none of its reviews came in');
  },

  'reputation.source.connect.ac22': async ({ h, expect }) => {
    const before = ids(await listed(h, expect));
    const { refs, pending } = await waiting(h, expect, ['Acme Vets Forest Road', 'Acme Vets Meadow Way']);
    guide(h).nextChoice({ omit: refs });
    const message = refused(expect, await choose(acme(h), pending, refs), 'invalid_input', 'choosing when the site answers none of the chosen', 'pending');
    mentions(expect, message, ['no location'], 'the refusal says the sign-in gave no location to connect');
    expect.equal(ids(await listed(h, expect)), before, 'nothing is connected');
  },

  'reputation.source.connect.ac23': async ({ h, expect }) => {
    const before = ids(await listed(h, expect));
    const { refs, pending } = await waiting(h, expect, ['Acme Salon Victoria Road', 'Acme Salon Albert Square']);
    guide(h).nextChoice({ rights: ['reply'] });
    const message = refused(expect, await choose(acme(h), pending, refs), 'invalid_input', 'choosing when the site grants no access to reviews', 'pending');
    mentions(expect, message, ['reviews'], 'the refusal names the missing right');
    expect.equal(ids(await listed(h, expect)), before, 'nothing is connected');
  },

  'reputation.source.connect.ac24': async ({ h, expect }) => {
    const { refs, sources } = await connectedSeveral(h, expect, ['Acme Gym Station Road', 'Acme Gym Harbour View']);
    const [station, harbour] = sources;
    const harbourRef = refs[1];
    if (station === undefined || harbour === undefined || harbourRef === undefined) throw new Error('two sources were not connected');
    const [handedBack, live] = [guide(h).revokes().length, guide(h).live()];
    const gone = await done(expect, acme(h), M.SourceDisconnect, { id: station.id }, 'disconnecting one of the two');
    expect.equal([gone.status, guide(h).revokes().length, guide(h).live()], ['disconnected', handedBack, live], 'it is disconnected, and the token is not handed back to the site');
    guide(h).leave(harbourRef, { rating: 4, body: 'Harbour View: friendly staff at the desk.', author: 'Tomas Reyes' });
    await fifteenMinutes(h);
    const read = await reviewByBody(h, expect, harbour.id, 'Harbour View: friendly staff at the desk.');
    const other = await done(expect, acme(h), M.SourceGet, { id: harbour.id }, 'reading the other source');
    expect.equal([read.rating, other.status], [4, 'connected'], 'the other location stays connected and its new review is read');
  },

  'reputation.source.connect.ac25': async ({ h, expect }) => {
    const { refs, sources } = await connectedSeveral(h, expect, ['Acme Spa Orchard Road', 'Acme Spa Garden Walk']);
    const [orchard, garden] = sources;
    const orchardRef = refs[0];
    if (orchard === undefined || garden === undefined || orchardRef === undefined) throw new Error('two sources were not connected');
    const [handedBack, live] = [guide(h).revokes().length, guide(h).live()];
    await done(expect, acme(h), M.SourceDisconnect, { id: garden.id }, 'disconnecting the first of the two');
    expect.equal(guide(h).revokes().length, handedBack, 'the token stays with the first disconnect');
    await done(expect, acme(h), M.SourceDisconnect, { id: orchard.id }, 'disconnecting the last of the two');
    expect.equal([guide(h).revokes().length, guide(h).live(), guide(h).liveTokens(orchardRef)], [handedBack + 1, live - 1, 0], 'the last disconnect hands the token back to the site, once');
    const before = ids(await listed(h, expect));
    const { code, state } = await signedIn(h, expect, [orchardRef]);
    const again = await done(expect, acme(h), M.SourceConnect, { site: GUIDE, code, state }, 'signing in again for the same location');
    expect.equal([again.source?.id, again.source?.status, ids(await listed(h, expect))], [orchard.id, 'connected', before], 'the same source is connected again, not a second one');
    guide(h).leave(orchardRef, { rating: 5, body: 'Orchard Road: the new treatment room is wonderful.', author: 'Hana Sato' });
    await fifteenMinutes(h);
    const read = await reviewByBody(h, expect, orchard.id, 'Orchard Road: the new treatment room is wonderful.');
    expect.equal(read.rating, 5, 'and its new review is read with the new token');
  },

  'reputation.source.connect.ac26': async ({ h, expect }) => {
    const { source, ref } = await connectedOne(h, expect, 'Acme Bakery Mill Street');
    const before = ids(await listed(h, expect));
    const { code, state } = await signedIn(h, expect, [ref]);
    const again = await done(expect, acme(h), M.SourceConnect, { site: GUIDE, code, state }, 'signing in again for a location already connected');
    expect.equal([again.source?.id, again.source?.status, ids(again.sources), ids(await listed(h, expect))], [source.id, 'connected', [source.id], before], 'the same source is answered, connected, and no second one is made');
  },

  'reputation.source.connect.ac27': async ({ h, expect }) => {
    const { source, ref } = await connectedOne(h, expect, 'Acme Bakery Church Lane');
    guide(h).failRevoke(true);
    let outcome;
    try {
      outcome = await call(acme(h), M.SourceDisconnect, { id: source.id });
    } finally {
      guide(h).failRevoke(false);
    }
    expect.ok(!outcome.ok, `the disconnect fails when the site does not take the token back (${JSON.stringify(outcome)})`);
    const after = await done(expect, acme(h), M.SourceGet, { id: source.id }, 'reading the source');
    expect.equal([after.status, guide(h).liveTokens(ref)], ['connected', 1], 'the source stays connected and its token is live at the site');
    guide(h).leave(ref, { rating: 3, body: 'Church Lane: the queue was long but the bread was worth it.', author: 'Omar Haddad' });
    await fifteenMinutes(h);
    const read = await reviewByBody(h, expect, source.id, 'Church Lane: the queue was long but the bread was worth it.');
    expect.equal(read.rating, 3, 'its token is kept: a new review is still read');
  },

  'reputation.source.connect.ac28': async ({ h, expect }) => {
    const seen: unknown[] = [];
    const keep = (what: string, outcome: Awaited<ReturnType<typeof call>>): unknown => {
      seen.push(outcome);
      return expect.done<unknown>(outcome, what);
    };
    const refs = ['Acme Studio Canal Side', 'Acme Studio Tower Street'].map((name) => spot(h, name));
    keep('asking for the link', await call(acme(h), M.SourceConnect, { site: GUIDE }));
    const { code, state } = await signedIn(h, expect, refs);
    const first = M.SourceConnect.output.parse(keep('finishing the sign-in', await call(acme(h), M.SourceConnect, { site: GUIDE, code, state })));
    const second = M.SourceConnect.output.parse(keep('choosing both', await call(acme(h), M.SourceConnect, { site: GUIDE, pending: first.pending ?? '', refs })));
    expect.equal(second.sources.length, 2, 'both locations are connected');
    keep('listing the sources', await call(acme(h), M.SourceList, {}));
    for (const source of second.sources) keep('reading a source', await call(acme(h), M.SourceGet, { id: source.id }));
    for (const source of second.sources) keep('disconnecting a source', await call(acme(h), M.SourceDisconnect, { id: source.id }));
    seen.push(await entries(h, second.sources.map((s) => s.id)));
    const issued = guide(h).issued();
    const text = JSON.stringify(seen);
    expect.ok(issued.length >= 2 && guide(h).revokes().length > 0, `the site gave tokens for this sign-in and took one back (${issued.length} given)`);
    expect.equal(issued.filter((token) => text.includes(token)).length, 0, 'no token the site gave is in any answer or in the Activity log entries about the sources');
  },

  'reputation.source.connect.ac29': async ({ h, expect }) => {
    const before = ids(await listed(h, expect));
    const ref = spot(h, 'Acme Bakery Queens Road');
    const one = await signedIn(h, expect, [ref]);
    const { refs, pending } = await waiting(h, expect, ['Acme Bakery Bank Street', 'Acme Bakery Fair Green']);
    const asked = guide(h).chooseCalls();
    await asLacking(h, 'reputation', ['manage-settings'], async (d) => {
      refused(expect, await call(d, M.SourceConnect, { site: GUIDE, code: one.code, state: one.state }), 'forbidden', 'finishing a sign-in without the right');
      refused(expect, await choose(d, pending, refs), 'forbidden', 'choosing locations without the right');
    });
    expect.equal([ids(await listed(h, expect)), guide(h).chooseCalls()], [before, asked], 'nothing is connected and the site was sent no choice');
    const single = await done(expect, acme(h), M.SourceConnect, { site: GUIDE, code: one.code, state: one.state }, 'the Admin finishing the same sign-in');
    const several = await done(expect, acme(h), M.SourceConnect, { site: GUIDE, pending, refs }, 'the Admin choosing with the same pending');
    expect.equal([single.source?.status, several.sources.length], ['connected', 2], 'the refusals reached neither the code nor the pending: the Admin still uses both');
  },

  'reputation.source.connect.ac30': async ({ h, expect }) => {
    const names = ['Acme Hotel Riverside', 'Acme Hotel Old Mill'];
    const mine = await connectedSeveral(h, expect, names);
    const theirsBefore = await listed(h, expect, birch(h));
    const signIn = await signedIn(h, expect, mine.refs, { d: birch(h) });
    const waits = await done(expect, birch(h), M.SourceConnect, { site: GUIDE, code: signIn.code, state: signIn.state }, "Birch finishing its own sign-in for the same locations");
    const theirs = await done(expect, birch(h), M.SourceConnect, { site: GUIDE, pending: waits.pending ?? '', refs: mine.refs }, 'Birch choosing both');
    expect.equal(theirs.sources.length, 2, 'Birch connects both for itself');
    expect.ok(theirs.sources.every((s) => !ids(mine.sources).includes(s.id)), "Birch's sources are its own, not Acme's");
    expect.equal(ids(await listed(h, expect, birch(h))), ids([...theirsBefore, ...theirs.sources]), "Birch's list holds its two and none of Acme's");
    expect.ok((await listed(h, expect)).every((s) => !ids(theirs.sources).includes(s.id)), "Acme's list holds none of Birch's");
    const [handedBack, live] = [guide(h).revokes().length, guide(h).live()];
    for (const source of mine.sources) await done(expect, acme(h), M.SourceDisconnect, { id: source.id }, `Acme disconnecting ${source.name}`);
    expect.equal([guide(h).revokes().length, guide(h).live()], [handedBack + 1, live - 1], "only Acme's token goes back to the site");
    const [riverside] = mine.refs;
    const birchRiverside = theirs.sources.find((s) => s.name === 'Acme Hotel Riverside');
    if (riverside === undefined || !birchRiverside) throw new Error('Birch has no source for the first location');
    guide(h).leave(riverside, { rating: 5, body: 'Riverside: a quiet room and a kind welcome.', author: 'Leila Brandt' });
    await fifteenMinutes(h);
    const read = (await reviewsOf(h, expect, { sourceId: birchRiverside.id }, BIRCH_ADMIN, 'Birch')).find((r) => r.body === 'Riverside: a quiet room and a kind welcome.');
    expect.ok(read !== undefined, "Birch's source still reads the location's new review");
    expect.equal((await reviewsOf(h, expect, { sourceId: mine.sources[0]?.id ?? '', includeRemoved: true })).filter((r) => r.body === 'Riverside: a quiet room and a kind welcome.'), [], "and Acme's disconnected source does not");
  },

  'reputation.source.connect.ac31': async ({ h, expect }) => {
    const before = ids(await listed(h, expect));
    const ref = spot(h, 'Acme Bakery Weir Lane');
    const mine = await signedIn(h, expect, [ref]);
    const other = await signedIn(h, expect, [spot(h, 'Acme Bakery Tanner Row')]);
    const message = refused(expect, await call(acme(h), M.SourceConnect, { site: GUIDE, code: mine.code, state: other.state }), 'invalid_input', "this link's code with the good state of another link", 'code');
    mentions(expect, message, ['refused the sign-in'], "the refusal passes on the site's own");
    expect.equal(ids(await listed(h, expect)), before, 'nothing is connected');
    refused(expect, await call(acme(h), M.SourceConnect, { site: GUIDE, code: mine.code, state: mine.state }), 'invalid_input', 'the same code again, now with its own state', 'code');
    refused(expect, await call(acme(h), M.SourceConnect, { site: GUIDE, code: other.code, state: other.state }), 'invalid_input', "the other link's own code with its state, which the refused try used", 'state');
    expect.equal(ids(await listed(h, expect)), before, 'still nothing is connected');
    const fresh = await signedIn(h, expect, [ref]);
    const out = await done(expect, acme(h), M.SourceConnect, { site: GUIDE, code: fresh.code, state: fresh.state }, 'signing in again through a new link');
    expect.equal([out.source?.name, out.source?.status], ['Acme Bakery Weir Lane', 'connected'], 'a new sign-in through a new link connects the profile');
  },
} satisfies Bindings;
