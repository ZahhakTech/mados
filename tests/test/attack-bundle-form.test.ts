// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Driver, Harness, Outcome } from '../src/index.ts';
import { OWNER, bootPhone, code, objects, ok, rest } from './attack-phone.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootPhone();
});
afterAll(async () => {
  await h.close();
});

const MB5 = 5 * 1024 * 1024;
const GB_ADDRESS = { lines: ['1 High Street'], city: 'London', region: null, postalCode: 'EC1A 1AA', country: 'GB' };
const DE_ADDRESS = { lines: ['Unter den Linden 1'], city: 'Berlin', region: null, postalCode: '10117', country: 'DE' };
const US_ADDRESS = { lines: ['1 Main Street'], city: 'Washington', region: 'DC', postalCode: '20001', country: 'US' };

let tags = 0;
const business = (what: string) => `${what} ${Date.now().toString(36)}${++tags}`;

function pdf(size = 400): Buffer {
  const head = Buffer.from('%PDF-1.7\n%\xE2\xE3\xCF\xD3\n', 'latin1');
  const tail = Buffer.from('\n%%EOF\n', 'latin1');
  return Buffer.concat([head, randomBytes(size - head.length - tail.length), tail]);
}
const png = () => Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex'), randomBytes(64), Buffer.from('0000000049454e44ae426082', 'hex')]);
const jpeg = () => Buffer.concat([Buffer.from('ffd8ffe000104a46494600010100000100010000', 'hex'), randomBytes(64), Buffer.from('ffd9', 'hex')]);

interface Doc {
  kind: string;
  fileName: string;
  contentType: string;
  contentBase64: string;
}
const doc = (bytes: Buffer, fileName: string, contentType: string, kind = 'proof-of-address'): Doc => ({ kind, fileName, contentType, contentBase64: bytes.toString('base64') });

interface BundleOut {
  id: string;
  country: string;
  numberType: string;
  status: string;
  rejectionReason: string | null;
  rejectedField: string | null;
  address: { lines: string[]; country: string } | null;
  documents: { id: string; kind: string; fileName: string }[];
}

const sent = (name: string) => h.fakes.carrier.submissions.filter((s) => s.kind === 'regulatory-bundle' && s.subject === name);
const kept = async (name: string) => objects(h, 'bundle', { field: 'businessName', value: name });

const fieldOf = (outcome: Outcome) => (outcome.ok ? null : (outcome.error.fields?.map((f) => f.path).join(',') ?? ''));
const refusal = (outcome: Outcome) => (outcome.ok ? 'ok' : `${outcome.error.code} on ${fieldOf(outcome) || '(no field)'}`);
const refusedOr = (outcome: Outcome) => (outcome.ok ? 'ok' : outcome.error.code === 'not_found' || outcome.error.code === 'forbidden' ? 'refused' : outcome.error.code);

async function keptAnywhere(needles: readonly string[]): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ s: string; t: string; c: string }>(
    `SELECT c.table_schema AS s, c.table_name AS t, c.column_name AS c FROM information_schema.columns c
       JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
      WHERE c.data_type IN ('text', 'jsonb', 'json', 'character varying') AND c.table_schema NOT IN ('pg_catalog', 'information_schema', 'pg_toast')`,
  );
  const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;
  const patterns = needles.map((n) => `%${n}%`);
  const found: string[] = [];
  for (const r of rows) {
    const hit = await h.pools.admin.query(`SELECT 1 FROM ${quote(r.s)}.${quote(r.t)} WHERE ${quote(r.c)}::text LIKE ANY ($1::text[]) LIMIT 1`, [patterns]);
    if ((hit.rowCount ?? 0) > 0) found.push(`${r.s}.${r.t}.${r.c}`);
  }
  return found;
}
const needleOf = (d: Doc) => d.contentBase64.slice(40, 80);

const create = (driver: Driver, name: string, documents: Doc[], more: Record<string, unknown> = {}) =>
  driver.call('regulatory-bundles.create', { country: 'GB', numberType: 'local', businessName: name, address: GB_ADDRESS, documents, ...more });

async function filed(subAccount: string, numberType: 'local' | 'mobile', outcome: 'approved' | 'rejected' | 'in-review', name = business(`${subAccount} ${numberType}`)): Promise<BundleOut> {
  const made = ok<BundleOut>(await create(rest(h, OWNER, subAccount), name, [doc(pdf(), 'bill.pdf', 'application/pdf')], { numberType }), `filing a GB ${numberType} bundle in ${subAccount}`);
  if (outcome !== 'in-review') await h.fakes.carrier.decide('regulatory-bundle', outcome, { subject: name, ...(outcome === 'rejected' ? { reason: 'The document is unreadable.', field: 'documents' } : {}) });
  const now = ok<BundleOut>(await rest(h, OWNER, subAccount).call('regulatory-bundles.get', { id: made.id }), 'reading the bundle back');
  expect(now.status, `the carrier's decision on ${name} reached us`).toBe(outcome);
  return now;
}

let numbers = 0;
function gbNumber(type: 'local' | 'mobile'): string {
  const n = String(100 + (++numbers % 900)).padStart(3, '0');
  const number = type === 'mobile' ? `+447700900${n}` : `+442079460${n}`;
  h.fakes.carrier.offer([{ number, country: 'GB', type, abilities: ['sms', 'voice'] }]);
  return number;
}

describe('documents: the 5 MB cap and PDF, PNG or JPEG hold on the server', () => {
  it('holds: a real PDF of exactly 5 MB, a PNG and a JPEG are filed, and the carrier is given each file as it was sent', async () => {
    const gb = business('Exact Five Ltd');
    const big = doc(pdf(MB5), 'utility-bill.pdf', 'application/pdf');
    const made = await create(rest(h), gb, [big]);
    const de = business('Bilder GmbH');
    const proof = doc(png(), 'bill.png', 'image/png');
    const registration = doc(jpeg(), 'register.jpg', 'image/jpeg', 'business-registration');
    const both = await rest(h).call('regulatory-bundles.create', { country: 'DE', numberType: 'local', businessName: de, address: DE_ADDRESS, documents: [proof, registration] });
    const byName = new Map([big, proof, registration].map((d) => [d.fileName, d.contentBase64]));
    const given = (name: string) =>
      sent(name).flatMap((s) => (s.details['documents'] as { fileName: string; contentType: string; contentBase64: string }[]).map((d) => `${d.fileName} ${d.contentType} ${d.contentBase64 === byName.get(d.fileName) ? 'as sent' : 'changed'}`));
    expect({ gb: refusal(made), de: refusal(both), gbGiven: given(gb), deGiven: given(de).sort() }).toEqual({
      gb: 'ok',
      de: 'ok',
      gbGiven: ['utility-bill.pdf application/pdf as sent'],
      deGiven: ['bill.png image/png as sent', 'register.jpg image/jpeg as sent'],
    });
    const out = (made.ok ? made.data : null) as BundleOut | null;
    expect(out?.documents.map((d) => d.fileName)).toEqual(['utility-bill.pdf']);
  }, 120_000);

  it('holds: a document filed is kept only by its name: its bytes are in no table of ours', async () => {
    const name = business('Kept Names Ltd');
    const file = doc(pdf(2000), 'bill.pdf', 'application/pdf');
    ok(await create(rest(h), name, [file]), 'filing a bundle with a PDF');
    expect(await keptAnywhere([needleOf(file)]), 'the tables holding the file').toEqual([]);
  }, 120_000);

  const html = () => Buffer.from(`<!doctype html><html><body><script>alert(1)</script>${randomBytes(24).toString('hex')}</body></html>`);
  const svg = () => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><text>${randomBytes(24).toString('hex')}</text></svg>`);
  const exe = () => Buffer.concat([Buffer.from('MZ\x90\x00\x03\x00\x00\x00\x04\x00\x00\x00\xff\xff\x00\x00', 'latin1'), randomBytes(96)]);
  const zip = () => Buffer.concat([Buffer.from('504b0304140000000800', 'hex'), randomBytes(96)]);

  it('regression: a file that is not a PDF, PNG or JPEG is refused on the server and sent nowhere: HTML, SVG, an executable or a ZIP renamed .pdf or declared application/pdf (was: filed and sent; registrations.ts, the documents took any contentType and any bytes; checkBundle, :69, checks only their kinds)', async () => {
    const cases: [string, Doc][] = [
      ['an HTML page renamed .pdf', doc(html(), 'bill.pdf', 'application/pdf')],
      ['an SVG renamed .pdf', doc(svg(), 'bill.pdf', 'application/pdf')],
      ['an executable renamed .pdf', doc(exe(), 'bill.pdf', 'application/pdf')],
      ['a ZIP renamed .pdf', doc(zip(), 'bill.pdf', 'application/pdf')],
      ['an HTML page as it is', doc(html(), 'bill.html', 'text/html')],
      ['an SVG as it is', doc(svg(), 'bill.svg', 'image/svg+xml')],
      ['an HTML page declared a PNG', doc(html(), 'bill.png', 'image/png')],
    ];
    const seen: Record<string, string> = {};
    const tried = async (what: string, driver: Driver, file: Doc) => {
      const name = business('Wrong Bytes Ltd');
      const outcome = await create(driver, name, [file]);
      seen[what] = `${code(outcome)}; names documents.0: ${(fieldOf(outcome) ?? '').startsWith('documents.0')}; kept ${(await kept(name)).length}; sent ${sent(name).length}`;
    };
    for (const [what, file] of cases) await tried(what, rest(h), file);
    const byAgent = doc(html(), 'bill.pdf', 'application/pdf');
    await tried('an HTML page renamed .pdf, over MCP', h.assistant(OWNER, { subAccount: 'Acme' }).driver('mcp'), byAgent);
    const refused = 'invalid_input; names documents.0: true; kept 0; sent 0';
    expect(seen).toEqual(Object.fromEntries(Object.keys(seen).map((what) => [what, refused])));
    expect(await keptAnywhere([...cases.map(([, d]) => needleOf(d)), needleOf(byAgent)]), 'the tables holding a refused file').toEqual([]);
  }, 180_000);

  it('regression: a file of 5 MB plus one byte is refused on the server and sent nowhere (was: filed and sent; only the form capped it)', async () => {
    const name = business('Too Big Ltd');
    const file = doc(pdf(MB5 + 1), 'bill.pdf', 'application/pdf');
    const outcome = await create(rest(h), name, [file]);
    expect({ code: code(outcome), field: (fieldOf(outcome) ?? '').startsWith('documents.0'), kept: (await kept(name)).length, sent: sent(name).length }).toEqual({ code: 'invalid_input', field: true, kept: 0, sent: 0 });
  }, 120_000);

  it('regression: an empty file is refused on the server and sent nowhere (was: filed and sent; Upload took an empty contentBase64)', async () => {
    const name = business('Empty File Ltd');
    const outcome = await create(rest(h), name, [{ kind: 'proof-of-address', fileName: 'bill.pdf', contentType: 'application/pdf', contentBase64: '' }]);
    expect({ code: code(outcome), field: (fieldOf(outcome) ?? '').startsWith('documents.0'), kept: (await kept(name)).length, sent: sent(name).length }).toEqual({ code: 'invalid_input', field: true, kept: 0, sent: 0 });
  });

  it('regression: fixing a rejected bundle with an HTML page renamed .pdf is refused, resubmits nothing and keeps the earlier document (was: resubmitted with the file; update took any document as create did)', async () => {
    const name = business('Fix Wrong Ltd');
    const bundle = ok<BundleOut>(await create(rest(h), name, [doc(pdf(), 'first.pdf', 'application/pdf')]), 'filing a bundle');
    await h.fakes.carrier.decide('regulatory-bundle', 'rejected', { subject: name, reason: 'The document is unreadable.', field: 'documents' });
    const before = sent(name).length;
    const outcome = await rest(h).call('regulatory-bundles.update', { id: bundle.id, documents: [doc(html(), 'second.pdf', 'application/pdf')] });
    const now = ok<BundleOut>(await rest(h).call('regulatory-bundles.get', { id: bundle.id }), 'reading the bundle');
    expect({ code: code(outcome), field: (fieldOf(outcome) ?? '').startsWith('documents.0'), sentAgain: sent(name).length - before, documents: now.documents.map((d) => d.fileName), status: now.status }).toEqual({
      code: 'invalid_input',
      field: true,
      sentAgain: 0,
      documents: ['first.pdf'],
      status: 'rejected',
    });
  });
});

describe('who may file and read bundles', () => {
  it("holds: a User, a Member, a key without phone's manage-settings and a User's assistant read only what they may and file nothing; the Owner's assistant files with no approval", async () => {
    const said: Record<string, string> = {};
    const tryAll = async (who: string, driver: Driver) => {
      const name = business(`By ${who}`);
      said[`${who} lists`] = refusedOr(await driver.call('regulatory-bundles.list', {}));
      said[`${who} reads countries`] = refusedOr(await driver.call('phone-numbers.countries', {}));
      said[`${who} files`] = `${refusedOr(await create(driver, name, [doc(pdf(), 'bill.pdf', 'application/pdf')]))}; sent ${sent(name).length}`;
    };
    const theirs = await filed('Acme', 'local', 'rejected');
    await tryAll('Sam', rest(h, 'Sam', 'Acme'));
    said['Sam fixes'] = refusedOr(await rest(h, 'Sam', 'Acme').call('regulatory-bundles.update', { id: theirs.id, address: { ...GB_ADDRESS, lines: ['2 High Street'] } }));
    await tryAll('Acme User over the CLI', h.as('Acme User', { subAccount: 'Acme' }).driver('cli'));
    const contact = ok<{ id: string }>(await rest(h).call('contacts.create', { firstName: 'Mo', email: `mo.${Date.now()}@example.com` }), 'a Contact of Acme');
    await tryAll('a Member', h.member('Acme', contact.id).driver('internal'));
    const viewKey = ok<{ key: { id: string }; secret: string }>(await rest(h).call('keys.create', { name: 'Phone view key', kind: 'scoped', rights: { phone: ['view'] } }), 'a key with phone view');
    await tryAll('a phone view key', h.app({ id: viewKey.key.id, secret: viewKey.secret }, { subAccount: 'Acme' }).driver('rest'));
    const contactsKey = ok<{ key: { id: string }; secret: string }>(await rest(h).call('keys.create', { name: 'Contacts key', kind: 'scoped', rights: { contacts: ['view'] } }), 'a key with contacts view');
    await tryAll('a contacts key', h.app({ id: contactsKey.key.id, secret: contactsKey.secret }, { subAccount: 'Acme' }).driver('rest'));
    await tryAll("Sam's assistant", h.assistant('Sam', { subAccount: 'Acme' }).driver('mcp'));
    await tryAll("the Owner's assistant", h.assistant(OWNER, { subAccount: 'Acme' }).driver('mcp'));
    expect(said).toEqual({
      'Sam lists': 'ok',
      'Sam reads countries': 'ok',
      'Sam files': 'refused; sent 0',
      'Sam fixes': 'refused',
      'Acme User over the CLI lists': 'ok',
      'Acme User over the CLI reads countries': 'ok',
      'Acme User over the CLI files': 'refused; sent 0',
      'a Member lists': 'refused',
      'a Member reads countries': 'refused',
      'a Member files': 'refused; sent 0',
      'a phone view key lists': 'ok',
      'a phone view key reads countries': 'ok',
      'a phone view key files': 'refused; sent 0',
      'a contacts key lists': 'refused',
      'a contacts key reads countries': 'refused',
      'a contacts key files': 'refused; sent 0',
      "Sam's assistant lists": 'ok',
      "Sam's assistant reads countries": 'ok',
      "Sam's assistant files": 'refused; sent 0',
      "the Owner's assistant lists": 'ok',
      "the Owner's assistant reads countries": 'ok',
      "the Owner's assistant files": 'ok; sent 1',
    });
    const still = ok<BundleOut>(await rest(h).call('regulatory-bundles.get', { id: theirs.id }), 'reading the bundle Sam tried to fix');
    expect(still.address?.lines).toEqual(GB_ADDRESS.lines);
  }, 180_000);

  it("holds: Birch's and Juniper's staff see nothing of Acme's bundle, its address or its documents, and cannot read or fix it by its id", async () => {
    const name = business('Acme Private Ltd');
    const street = `${Date.now()} Secret Lane`;
    const file = `acme-secret-${Date.now()}.pdf`;
    const acme = ok<BundleOut>(await create(rest(h), name, [doc(pdf(), file, 'application/pdf')], { address: { ...GB_ADDRESS, lines: [street] } }), 'filing an Acme bundle');
    await h.fakes.carrier.decide('regulatory-bundle', 'rejected', { subject: name, reason: 'Unreadable.', field: 'documents' });
    const views: [string, Driver][] = [
      ['Birch Admin in Birch', rest(h, 'Birch Admin', 'Birch')],
      ['the Owner in Birch', rest(h, OWNER, 'Birch')],
      ["the Owner's assistant in Birch", h.assistant(OWNER, { subAccount: 'Birch' }).driver('mcp')],
      ['Lee in Birch over the CLI', h.as('Lee', { subAccount: 'Birch' }).driver('cli')],
      ['the Owner of Juniper in Juniper', rest(h, 'Owner of Juniper', 'Juniper')],
    ];
    const said: Record<string, unknown> = {};
    for (const [who, driver] of views) {
      const answers = [await driver.call('regulatory-bundles.list', {}), await driver.call('regulatory-bundles.list', { country: 'GB', limit: 100 }), await driver.call('phone-numbers.countries', {})];
      const text = JSON.stringify(answers.map((a) => (a.ok ? a.data : a.error)));
      said[who] = {
        shows: [acme.id, street, file, name].filter((secret) => text.includes(secret)),
        get: code(await driver.call('regulatory-bundles.get', { id: acme.id })),
        fix: refusedOr(await driver.call('regulatory-bundles.update', { id: acme.id, address: { ...GB_ADDRESS, lines: ['9 Taken Road'] } })),
      };
    }
    said['Birch Admin naming Acme'] = { list: refusedOr(await rest(h, 'Birch Admin', 'Acme').call('regulatory-bundles.list', {})), get: refusedOr(await rest(h, 'Birch Admin', 'Acme').call('regulatory-bundles.get', { id: acme.id })) };
    const atAccount = await rest(h, OWNER, null).call('regulatory-bundles.list', {});
    said['the Owner at Account scope'] = atAccount.ok ? { shows: [acme.id, street, file].filter((s) => JSON.stringify(atAccount.data).includes(s)) } : 'refused';
    const nothing = { shows: [], get: 'not_found', fix: 'refused' };
    expect(said).toEqual({
      'Birch Admin in Birch': nothing,
      'the Owner in Birch': nothing,
      "the Owner's assistant in Birch": nothing,
      'Lee in Birch over the CLI': nothing,
      'the Owner of Juniper in Juniper': nothing,
      'Birch Admin naming Acme': { list: 'refused', get: 'refused' },
      'the Owner at Account scope': atAccount.ok ? { shows: [] } : 'refused',
    });
    const after = ok<BundleOut>(await rest(h).call('regulatory-bundles.get', { id: acme.id }), "reading Acme's bundle");
    expect(after.address?.lines).toEqual([street]);
  }, 180_000);
});

describe('the purchase gate', () => {
  it("holds: a GB local number waits for Acme's own approved GB local bundle: none, Birch's, a pending, a rejected and an approved mobile one each hold it", async () => {
    const number = gbNumber('local');
    const buy = (more: Record<string, unknown> = {}) => rest(h).call('phone-numbers.buy', { number, ...more });
    const held = () => h.fakes.carrier.numbers.some((n) => n.number === number && n.status === 'active');
    const said: Record<string, string> = {};
    said['no bundle'] = refusal(await buy());
    const birch = await filed('Birch', 'local', 'approved');
    said["Birch's approved bundle"] = refusal(await buy());
    said["Birch's approved bundle named"] = refusal(await buy({ bundleId: birch.id }));
    const pending = await filed('Acme', 'local', 'in-review');
    said['a pending bundle'] = refusal(await buy());
    said['a pending bundle named'] = refusal(await buy({ bundleId: pending.id }));
    const rejected = await filed('Acme', 'local', 'rejected');
    said['a rejected bundle'] = refusal(await buy());
    said['a rejected bundle named'] = refusal(await buy({ bundleId: rejected.id }));
    await filed('Acme', 'mobile', 'approved');
    said['an approved mobile bundle'] = refusal(await buy());
    said['the carrier sold it meanwhile'] = held() ? 'yes' : 'no';
    const approved = await filed('Acme', 'local', 'approved');
    const bought = await buy();
    said['an approved local bundle'] = refusal(bought);
    expect(said).toEqual({
      'no bundle': 'invalid_input on bundleId',
      "Birch's approved bundle": 'invalid_input on bundleId',
      "Birch's approved bundle named": 'not_found on (no field)',
      'a pending bundle': 'invalid_input on bundleId',
      'a pending bundle named': 'invalid_input on bundleId',
      'a rejected bundle': 'invalid_input on bundleId',
      'a rejected bundle named': 'invalid_input on bundleId',
      'an approved mobile bundle': 'invalid_input on bundleId',
      'the carrier sold it meanwhile': 'no',
      'an approved local bundle': 'ok',
    });
    const record = (bought.ok ? bought.data : {}) as { country?: string; type?: string };
    const [mine] = (await objects(h, 'number', { field: 'number', value: number })).filter((n) => n.deleted_at === null);
    expect({ country: record.country, type: record.type, bundleId: mine?.data['bundleId'], held: held() }).toEqual({ country: 'GB', type: 'local', bundleId: approved.id, held: true });
  }, 180_000);
});

describe('phone-numbers.countries agrees with what is offered', () => {
  it('holds: every country and type the picker offers is one the search answers, at the price the search gives, needing the documents create asks for', async () => {
    const listed = ok<{ countries: { country: string; types: { type: string; monthlyPrice: { amountMicros: number; currency: string } }[]; bundleDocuments: string[] | null }[] }>(
      await rest(h).call('phone-numbers.countries', {}),
      'reading the countries',
    ).countries;
    h.fakes.carrier.offer([
      { number: '+447700900990', country: 'GB', type: 'mobile', abilities: ['sms', 'voice'] },
      { number: '+442079460990', country: 'GB', type: 'local', abilities: ['sms', 'voice'] },
      { number: '+493012345990', country: 'DE', type: 'local', abilities: ['voice'] },
    ]);
    const disagree: string[] = [];
    for (const c of listed) {
      for (const t of c.types) {
        const found = await rest(h).call('phone-numbers.search', { country: c.country, type: t.type, limit: 5 });
        if (!found.ok) {
          disagree.push(`${c.country} ${t.type}: the picker offers it, the search answers ${refusal(found)}`);
          continue;
        }
        for (const n of (found.data as { numbers: { number: string; type: string; monthlyPrice: { amountMicros: number } }[] }).numbers) {
          if (n.type === t.type && n.monthlyPrice.amountMicros !== t.monthlyPrice.amountMicros) disagree.push(`${c.country} ${t.type}: the picker says ${t.monthlyPrice.amountMicros}, the search sells ${n.number} at ${n.monthlyPrice.amountMicros}`);
        }
      }
      if (c.types.length === 0) disagree.push(`${c.country}: listed with no type`);
    }
    expect(disagree).toEqual([]);
    const byCountry = new Map(listed.map((c) => [c.country, c]));
    expect({ gb: byCountry.get('GB')?.bundleDocuments, de: byCountry.get('DE')?.bundleDocuments, us: byCountry.get('US')?.bundleDocuments }).toEqual({ gb: ['proof-of-address'], de: ['proof-of-address', 'business-registration'], us: null });
    const asked: Record<string, string> = {};
    for (const c of listed.filter((x) => x.bundleDocuments !== null && x.bundleDocuments.length > 0)) {
      const kinds = c.bundleDocuments ?? [];
      const name = business(`Short ${c.country}`);
      const outcome = await rest(h).call('regulatory-bundles.create', {
        country: c.country,
        numberType: 'local',
        businessName: name,
        address: { lines: ['1 Road'], city: 'City', region: null, postalCode: '1000', country: c.country },
        documents: kinds.slice(1).map((kind) => doc(pdf(), `${kind}.pdf`, 'application/pdf', kind)),
      });
      asked[c.country] = `${refusal(outcome)}; names ${kinds[0] ?? ''}: ${!outcome.ok && outcome.error.message.includes(kinds[0] ?? '')}; sent ${sent(name).length}`;
    }
    expect(Object.keys(asked).length, 'the picker names at least one country that needs a bundle').toBeGreaterThan(0);
    for (const [country, said] of Object.entries(asked)) expect(said, country).toMatch(/^invalid_input on documents; names [a-z-]+: true; sent 0$/);
  }, 300_000);
});

describe('address and fix and resubmit', () => {
  it('holds: a GB bundle with an address in the US is refused on address over the CLI and REST, sending nothing', async () => {
    const said: Record<string, string> = {};
    for (const [surface, driver] of [
      ['cli', h.as(OWNER, { subAccount: 'Acme' }).driver('cli')],
      ['rest', rest(h)],
    ] as const) {
      const name = business(`Abroad ${surface}`);
      said[surface] = `${refusal(await create(driver, name, [doc(pdf(), 'bill.pdf', 'application/pdf')], { address: US_ADDRESS }))}; sent ${sent(name).length}; kept ${(await kept(name)).length}`;
    }
    const name = business('Abroad fix');
    const made = await filed('Acme', 'local', 'rejected', name);
    said['fix'] = refusal(await h.as(OWNER, { subAccount: 'Acme' }).driver('cli').call('regulatory-bundles.update', { id: made.id, address: US_ADDRESS }));
    expect(said).toEqual({ cli: 'invalid_input on address; sent 0; kept 0', rest: 'invalid_input on address; sent 0; kept 0', fix: 'invalid_input on address' });
    const after = ok<BundleOut>(await rest(h).call('regulatory-bundles.get', { id: made.id }), 'reading the bundle');
    expect({ country: after.address?.country, sentAgain: sent(name).length }).toEqual({ country: 'GB', sentAgain: 1 });
  }, 120_000);

  it('holds: a rejected DE bundle fixed by its address keeps its documents, a replaced document keeps the other, and an unchanged bundle in review is not sent again', async () => {
    const name = business('Fixer GmbH');
    const made = ok<BundleOut>(
      await rest(h).call('regulatory-bundles.create', {
        country: 'DE',
        numberType: 'local',
        businessName: name,
        address: DE_ADDRESS,
        documents: [doc(pdf(), 'bill.pdf', 'application/pdf'), doc(pdf(), 'register.pdf', 'application/pdf', 'business-registration')],
      }),
      'filing a DE bundle',
    );
    await h.fakes.carrier.decide('regulatory-bundle', 'rejected', { subject: name, reason: 'The address does not match the bill.', field: 'address' });
    const rejected = ok<BundleOut>(await rest(h).call('regulatory-bundles.get', { id: made.id }), 'reading the rejected bundle');
    const moved = { ...DE_ADDRESS, lines: ['Friedrichstrasse 2'] };
    const byAddress = await rest(h).call('regulatory-bundles.update', { id: made.id, address: moved });
    const sentAfterAddress = sent(name).length;
    const replaced = await rest(h).call('regulatory-bundles.update', { id: made.id, documents: [doc(pdf(), 'new-bill.pdf', 'application/pdf')] });
    const sentAfterReplace = sent(name).length;
    const again = await rest(h).call('regulatory-bundles.update', { id: made.id, documents: [{ kind: 'proof-of-address', fileName: 'new-bill.pdf', contentType: 'application/pdf', contentBase64: pdf().toString('base64') }] });
    const unchanged = await rest(h).call('regulatory-bundles.update', { id: made.id });
    const final = ok<BundleOut>(await rest(h).call('regulatory-bundles.get', { id: made.id }), 'reading the bundle');
    const files = (o: Outcome) => (o.ok ? (o.data as BundleOut).documents.map((d) => `${d.kind}:${d.fileName}`).sort() : refusal(o));
    expect({
      rejected: [rejected.status, rejected.rejectionReason, rejected.rejectedField],
      byAddress: files(byAddress),
      sentAfterAddress,
      replaced: files(replaced),
      sentAfterReplace,
      again: refusal(again),
      unchanged: refusal(unchanged),
      sentAtEnd: sent(name).length,
      final: [final.status, final.address?.lines[0]],
    }).toEqual({
      rejected: ['rejected', 'The address does not match the bill.', 'address'],
      byAddress: ['business-registration:register.pdf', 'proof-of-address:bill.pdf'],
      sentAfterAddress: 2,
      replaced: ['business-registration:register.pdf', 'proof-of-address:new-bill.pdf'],
      sentAfterReplace: 3,
      again: 'ok',
      unchanged: 'ok',
      sentAtEnd: 3,
      final: ['in-review', 'Friedrichstrasse 2'],
    });
  }, 120_000);
});
