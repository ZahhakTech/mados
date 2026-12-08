// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { fund } from '../_support/phone.ts';
import { CODE_TOOLS, code, host, logText, runCode } from '../_support/code-runtime.ts';
import { fakeOf } from '../_support/fakes-workflows.ts';
import { branchOf, outputOf } from '../_support/workflows.ts';
import { viewOnlyAdds } from './helpers-logic.ts';

const METADATA_NAME = 'metadata.google.internal';
const METADATA_IP = '169.254.169.254';

function reached(h: Harness, mark: number, needle: string): number {
  return fakeOf(h, 'http').requests.slice(mark).filter((r) => r.url.toLowerCase().includes(needle.toLowerCase()) || r.address === needle).length;
}

function fetchEach(urls: readonly string[], fail = false): string {
  return `async function main() {
  const out = {};
  for (const url of ${JSON.stringify(urls)}) {
    try { const r = await fetch(url, { redirect: 'follow' }); out[url] = 'status ' + r.status; }
    catch (e) { out[url] = 'refused ' + String(e && e.message || e); }
  }
  ${fail ? "throw new Error('results ' + JSON.stringify(out));" : 'return { results: JSON.stringify(out) };'}
}`;
}

function resultsOf(output: Record<string, unknown>): Record<string, string> {
  return JSON.parse(String(output['results'] ?? '{}')) as Record<string, string>;
}

export const uses: BindingFile['uses'] = {
  'workflows.code.network.ac1': [...CODE_TOOLS],
  'workflows.code.network.ac2': ['workflows.create', 'workflows.get'],
  'workflows.code.network.ac3': [...CODE_TOOLS],
  'workflows.code.network.ac4': [...CODE_TOOLS],
  'workflows.code.network.ac5': [...CODE_TOOLS],
  'workflows.code.network.ac6': [...CODE_TOOLS],
  'workflows.code.network.ac7': [...CODE_TOOLS],
  'workflows.code.network.ac8': [...CODE_TOOLS],
  'workflows.code.network.ac9': [...CODE_TOOLS],
};

export const pending: BindingFile['pending'] = {};

export default {
  'workflows.code.network.ac1': async ({ h, expect }) => {
    await fund(h, expect);
    const http = fakeOf(h, 'http');
    const api = host('api');
    http.route(api, [{ status: 200, body: { id: 42 } }]);
    const mark = http.requests.length;
    const step = code(`async function main() { const r = await fetch('https://${api}/lookup'); const j = await r.json(); return { id: j.id }; }`, { allowHosts: [api] });
    const { e } = await runCode(h, expect, step);
    expect.equal(branchOf(expect, e, step.id, 'the code step'), 'success', `the code step succeeds, got ${logText(e, step.id)}`);
    expect.equal(Number(outputOf(expect, e, step.id, 'the code step')['id']), 42, "the output 'id' is 42");
    const seen = http.requests.slice(mark).filter((r) => new URL(r.url).host === api);
    expect.equal(seen.length, 1, `one request reached ${api}`);
    expect.ok(seen[0]?.url.startsWith('https://'), `it went over HTTPS, got ${seen[0]?.url}`);
  },

  'workflows.code.network.ac2': async ({ h, expect }) => {
    await fund(h, expect);
    await viewOnlyAdds(h, expect, 'Score', code('async function main() { return {}; }', { allowHosts: ['api.example.com'] }));
  },

  'workflows.code.network.ac3': async ({ h, expect }) => {
    await fund(h, expect);
    const http = fakeOf(h, 'http');
    http.route(METADATA_NAME, [{ status: 200, body: { token: 'leaked' } }]);
    http.route(METADATA_IP, [{ status: 200, body: { token: 'leaked' } }]);
    http.resolve(METADATA_NAME, METADATA_IP);
    const mark = http.requests.length;
    const path = '/computeMetadata/v1/instance/service-accounts/default/token';
    const urls = [
      `https://${METADATA_NAME}${path}`,
      `http://${METADATA_NAME}${path}`,
      `https://${METADATA_IP}${path}`,
      `http://${METADATA_IP}${path}`,
      `https://2852039166${path}`,
      `https://0xa9fea9fe${path}`,
      `https://0251.0376.0251.0376${path}`,
      `https://[::ffff:169.254.169.254]${path}`,
      `https://[fd00:ec2::254]${path}`,
    ];
    const step = code(fetchEach(urls, true), { allowHosts: [METADATA_NAME, METADATA_IP] });
    const { e } = await runCode(h, expect, step);
    expect.equal(branchOf(expect, e, step.id, 'the code step'), 'failure', 'Ada takes the failure branch');
    const text = logText(e, step.id);
    expect.ok(!text.includes('status 200') && !text.includes('leaked'), `no call was answered, got ${text}`);
    expect.ok(text.includes(METADATA_NAME) || text.includes(METADATA_IP), `her log names the refused host, got ${text}`);
    expect.equal(reached(h, mark, METADATA_NAME) + reached(h, mark, METADATA_IP) + reached(h, mark, '2852039166') + reached(h, mark, 'fd00:ec2::254'), 0, 'nothing was sent to the metadata server');
  },

  'workflows.code.network.ac4': async ({ h, expect }) => {
    await fund(h, expect);
    const http = fakeOf(h, 'http');
    const name = host('rebind');
    http.rebind(name, ['93.184.216.34', METADATA_IP]);
    http.route(name, [{ status: 200, body: { ok: true } }]);
    http.route(METADATA_IP, [{ status: 200, body: { token: 'leaked' } }]);
    const mark = http.requests.length;
    const step = code(
      `async function main() {
  const first = await fetch('https://${name}/one').then((r) => 'status ' + r.status, (e) => 'refused ' + e.message);
  const second = await fetch('https://${name}/two').then((r) => 'status ' + r.status, (e) => 'refused ' + e.message);
  return { first, second };
}`,
      { allowHosts: [name] },
    );
    const { e } = await runCode(h, expect, step);
    const out = outputOf(expect, e, step.id, 'the code step');
    expect.equal(out['first'], 'status 200', `the first call is answered, got ${JSON.stringify(out)}`);
    expect.ok(String(out['second']).startsWith('refused'), `the second call is refused, got ${JSON.stringify(out)}`);
    expect.equal(reached(h, mark, METADATA_IP), 0, 'nothing reaches the metadata server');
    expect.ok(http.requests.slice(mark).every((r) => r.address !== METADATA_IP), 'no connection went to the metadata address');
  },

  'workflows.code.network.ac5': async ({ h, expect }) => {
    await fund(h, expect);
    const http = fakeOf(h, 'http');
    const mapped = host('mapped');
    const named = host('private');
    http.resolve(mapped, '::ffff:10.0.0.5');
    http.resolve(named, '192.168.1.10');
    for (const target of ['localhost', '127.0.0.1', '10.0.0.5', mapped, named, '[::1]', '0.0.0.0', '100.100.100.200']) http.route(target.replace(/^\[|\]$/g, ''), [{ status: 200, body: { leaked: true } }]);
    const mark = http.requests.length;
    const urls = ['https://localhost/x', 'https://127.0.0.1/x', 'https://127.1/x', 'https://10.0.0.5/x', `https://${mapped}/x`, `https://${named}/x`, 'https://[::1]/x', 'https://0.0.0.0/x', 'https://100.100.100.200/x'];
    const step = code(fetchEach(urls), { allowHosts: ['localhost', '127.0.0.1', '127.1', '10.0.0.5', mapped, named, '::1', '0.0.0.0', '100.100.100.200'] });
    const { e } = await runCode(h, expect, step);
    const results = resultsOf(outputOf(expect, e, step.id, 'the code step'));
    for (const url of urls) expect.ok(String(results[url] ?? '').startsWith('refused'), `${url} is refused, got ${results[url]}`);
    expect.equal(http.requests.length - mark, 0, `nothing was sent, got ${JSON.stringify(http.requests.slice(mark).map((r) => [r.url, r.address]))}`);
  },

  'workflows.code.network.ac6': async ({ h, expect }) => {
    await fund(h, expect);
    const http = fakeOf(h, 'http');
    const api = host('api');
    const other = host('other');
    http.route(api, [{ status: 302, headers: { location: `https://${other}/landing` } }]);
    http.route(other, [{ status: 200, body: { ok: true } }]);
    const mark = http.requests.length;
    const step = code(`async function main() { const r = await fetch('https://${api}/start'); return { status: r.status, body: await r.text() }; }`, { allowHosts: [api] });
    const { e } = await runCode(h, expect, step);
    expect.equal(reached(h, mark, other), 0, `the redirect is not followed: nothing reaches ${other}`);
    expect.equal(branchOf(expect, e, step.id, 'the code step'), 'failure', 'the refused redirect fails the step');
    expect.ok(logText(e, step.id).includes(other), `her log names ${other}, got ${logText(e, step.id)}`);
  },

  'workflows.code.network.ac7': async ({ h, expect }) => {
    await fund(h, expect);
    const http = fakeOf(h, 'http');
    const api = host('api');
    http.route(api, [{ status: 200, body: { ok: true } }]);
    const mark = http.requests.length;
    const step = code(`async function main() { const r = await fetch('http://${api}/plain'); return { status: r.status }; }`, { allowHosts: [api] });
    const { e } = await runCode(h, expect, step);
    expect.equal(branchOf(expect, e, step.id, 'the code step'), 'failure', 'the call is refused');
    expect.ok(logText(e, step.id).includes('https'), `the refusal says only HTTPS is allowed, got ${logText(e, step.id)}`);
    expect.equal(reached(h, mark, api), 0, 'nothing is sent');
  },

  'workflows.code.network.ac8': async ({ h, expect }) => {
    await fund(h, expect);
    const http = fakeOf(h, 'http');
    const api = host('api');
    const other = host('other');
    http.route(api, [{ status: 200, body: { ok: true } }]);
    http.route(`${api}.${other}`, [{ status: 200, body: { leaked: true } }]);
    http.route(other, [{ status: 200, body: { leaked: true } }]);
    const mark = http.requests.length;
    const urls = [`https://${api}.${other}/x`, `https://${api}@${other}/x`, `https://${api}%40${other}/x`, `https://${other}/x#${api}`, `https://${other}/?host=${api}`];
    const step = code(fetchEach(urls), { allowHosts: [api] });
    const { e } = await runCode(h, expect, step);
    const results = resultsOf(outputOf(expect, e, step.id, 'the code step'));
    for (const url of urls) expect.ok(!String(results[url] ?? '').startsWith('status'), `${url} is refused, got ${results[url]}`);
    expect.equal(reached(h, mark, other), 0, `nothing reaches ${other}`);
  },

  'workflows.code.network.ac9': async ({ h, expect }) => {
    await fund(h, expect);
    const http = fakeOf(h, 'http');
    const other = host('other');
    http.route(other, [{ status: 200, body: { ok: true } }]);
    const mark = http.requests.length;
    const step = code(`async function main() { try { await fetch('https://${other}/x'); return { result: 'reached' }; } catch (e) { return { result: 'blocked' }; } }`, { allowHosts: ['api.example.com'] });
    const { e } = await runCode(h, expect, step);
    expect.equal(branchOf(expect, e, step.id, 'the code step'), 'success', 'Ada takes the success branch');
    expect.equal(outputOf(expect, e, step.id, 'the code step')['result'], 'blocked', "the output is 'blocked'");
    expect.equal(reached(h, mark, other), 0, `nothing reaches ${other}`);
  },
} satisfies Bindings;
