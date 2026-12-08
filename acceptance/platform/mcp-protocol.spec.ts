// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { MODERN, granted, isRecord, modern, resultOf, rpcErrorOf, serverNameOf, wire } from '../_support/mcp-wire.ts';
import { USER } from '../_support/platform.ts';

const GRANT = ['grants.create'] as const;

export const uses: BindingFile['uses'] = {
  'platform.mcp.protocol.ac1': [...GRANT],
  'platform.mcp.protocol.ac2': [...GRANT, 'session.get'],
  'platform.mcp.protocol.ac3': [...GRANT],
  'platform.mcp.protocol.ac4': [...GRANT, 'session.get'],
  'platform.mcp.protocol.ac5': [...GRANT],
  'platform.mcp.protocol.ac6': [...GRANT],
};

const OLDER = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

const b64 = (text: string): string => Buffer.from(text, 'utf8').toString('base64');

export default {
  'platform.mcp.protocol.ac1': async ({ h, expect }) => {
    const { wire: a } = await granted(h, expect, USER, { access: 'full' });
    const asked = modern('server/discover');
    const newer = await a.send('server/discover', asked.params, asked.headers);
    const older = await a.send('server/discover', {});
    for (const [what, answer] of [['with the newer metadata', newer], ['without it', older]] as const) {
      const result = resultOf(answer);
      expect.equal(answer.status, 200, `server/discover ${what}: ${JSON.stringify(answer.body).slice(0, 300)}`);
      const listed = result['supportedVersions'];
      const versions: unknown[] = Array.isArray(listed) ? listed : [];
      expect.ok([MODERN, ...OLDER].every((v) => versions.includes(v)), `server/discover ${what} names the versions it speaks, got ${JSON.stringify(versions)}`);
      if (answer === newer) expect.ok(serverNameOf(result) !== null, `server/discover ${what} names the server: ${JSON.stringify(result).slice(0, 400)}`);
    }
  },

  'platform.mcp.protocol.ac2': async ({ h, expect }) => {
    const { wire: a } = await granted(h, expect, USER, { access: 'full' });
    const listing = modern('tools/list');
    const listed = await a.send('tools/list', listing.params, listing.headers);
    const list = resultOf(listed);
    expect.equal(listed.status, 200, `tools/list: ${JSON.stringify(listed.body).slice(0, 300)}`);
    expect.equal(list['resultType'], 'complete', 'the list is marked complete');
    expect.ok(serverNameOf(list) !== null, `the list names the server: ${JSON.stringify(list['_meta'])}`);
    const ttl = list['ttlMs'];
    expect.ok(typeof ttl === 'number' && ttl > 0, `the list says how long it may be kept: ${String(ttl)}`);
    expect.equal(list['cacheScope'], 'private', 'the list may be kept privately');
    const tools = list['tools'];
    expect.ok(Array.isArray(tools) && tools.length > 0, 'the list holds tools');
    const calling = modern('tools/call', { name: 'session_get', arguments: {} });
    const called = await a.send('tools/call', calling.params, calling.headers);
    const result = resultOf(called);
    expect.equal(called.status, 200, `tools/call: ${JSON.stringify(called.body).slice(0, 300)}`);
    expect.equal(result['isError'] === true, false, `session_get answers: ${JSON.stringify(result).slice(0, 300)}`);
    expect.equal(result['resultType'], 'complete', 'the call is marked complete');
    expect.ok(serverNameOf(result) !== null, `the call names the server: ${JSON.stringify(result['_meta'])}`);
  },

  'platform.mcp.protocol.ac3': async ({ h, expect }) => {
    const { wire: a } = await granted(h, expect, USER, { access: 'full' });
    const asked = modern('tools/list', {}, '1900-01-01');
    const answer = await a.send('tools/list', asked.params, asked.headers);
    const error = rpcErrorOf(answer);
    expect.equal([answer.status, error?.code], [400, -32022], `an unknown version is refused: ${JSON.stringify(answer.body).slice(0, 300)}`);
    const named = error?.data['supported'];
    const supported: unknown[] = Array.isArray(named) ? named : [];
    expect.ok([MODERN, ...OLDER].every((v) => supported.includes(v)), `the refusal names the versions the server speaks: ${JSON.stringify(error?.data)}`);
    expect.equal(error?.data['requested'], '1900-01-01', 'the refusal names the version asked for');
  },

  'platform.mcp.protocol.ac4': async ({ h, expect }) => {
    const { wire: a } = await granted(h, expect, USER, { access: 'full' });
    const listing = modern('tools/list');
    const calling = modern('tools/call', { name: 'session_get', arguments: {} });
    const tries: [string, string, Record<string, unknown>, Record<string, string>][] = [
      ['Mcp-Method naming another method', 'tools/list', listing.params, { ...listing.headers, 'mcp-method': 'tools/call' }],
      ['MCP-Protocol-Version naming another version', 'tools/list', listing.params, { ...listing.headers, 'mcp-protocol-version': '2025-11-25' }],
      ['Mcp-Name naming another tool', 'tools/call', calling.params, { ...calling.headers, 'mcp-name': 'contacts_list' }],
      ['Mcp-Name naming another tool, encoded', 'tools/call', calling.params, { ...calling.headers, 'mcp-name': `=?base64?${b64('contacts_list')}?=` }],
    ];
    for (const [what, method, params, headers] of tries) {
      const answer = await a.send(method, params, headers);
      const error = rpcErrorOf(answer);
      expect.equal([answer.status, error?.code], [400, -32020], `${what} is refused: ${JSON.stringify(answer.body).slice(0, 300)}`);
      expect.ok(/mismatch/i.test(error?.message ?? ''), `${what}: refused as a mismatch, said "${error?.message ?? ''}"`);
    }
    const matching = await a.send('tools/call', calling.params, { ...calling.headers, 'mcp-name': `=?base64?${b64('session_get')}?=` });
    const result = resultOf(matching);
    expect.equal(matching.status, 200, `an encoded Mcp-Name that matches is taken: ${JSON.stringify(matching.body).slice(0, 300)}`);
    expect.equal(result['isError'] === true, false, `session_get answers: ${JSON.stringify(result).slice(0, 300)}`);
  },

  'platform.mcp.protocol.ac5': async ({ h, expect }) => {
    const { wire: a } = await granted(h, expect, USER, { access: 'full' });
    const asked = modern('widgets/list');
    const newer = await a.send('widgets/list', asked.params, asked.headers);
    const older = await a.send('widgets/list', {});
    expect.equal([newer.status, rpcErrorOf(newer)?.code], [404, -32601], `the newer request is not found: ${JSON.stringify(newer.body).slice(0, 300)}`);
    expect.equal([older.status, rpcErrorOf(older)?.code], [200, -32601], `the older request answers as before: ${JSON.stringify(older.body).slice(0, 300)}`);
  },

  'platform.mcp.protocol.ac6': async ({ h, expect }) => {
    const { wire: a } = await granted(h, expect, USER, { access: 'full' });
    for (const version of ['2024-11-05', '2025-11-25', null] as const) {
      const params = { capabilities: {}, clientInfo: { name: 'Harbor desk', version: '1.0.0' }, ...(version === null ? {} : { protocolVersion: version }) };
      const answer = await a.send('initialize', params);
      const result = resultOf(answer);
      const what = version === null ? 'no version' : version;
      expect.equal(answer.status, 200, `initialize naming ${what}: ${JSON.stringify(answer.body).slice(0, 300)}`);
      expect.equal(result['protocolVersion'], version ?? MODERN, `initialize naming ${what} starts in that version`);
      expect.ok(isRecord(result['capabilities']) && isRecord(result['capabilities']['tools']), `initialize naming ${what} offers tools`);
      expect.ok(serverNameOf(result) !== null, `initialize naming ${what} names the server`);
    }
  },

  'platform.mcp.protocol.ac7': async ({ h, expect }) => {
    const host = h.world.brand('Harbor Digital').host;
    const visitor = wire(h, host, () => Promise.resolve(null));
    const asked = modern('server/discover');
    for (const [what, answer] of [
      ['with the newer metadata', await visitor.send('server/discover', asked.params, asked.headers)],
      ['without it', await visitor.send('server/discover', {})],
    ] as const) {
      expect.equal(answer.status, 401, `server/discover ${what} with no sign-in: ${JSON.stringify(answer.body).slice(0, 300)}`);
      const error = isRecord(answer.body['error']) ? answer.body['error'] : {};
      expect.equal(error['code'], 'unauthenticated', `server/discover ${what}: refused as not signed in`);
      const challenge = answer.headers.get('www-authenticate') ?? '';
      expect.ok(challenge.includes(`resource_metadata="https://${host}/.well-known/oauth-protected-resource/mcp"`), `server/discover ${what}: the refusal says where to sign in, got "${challenge}"`);
    }
  },
} satisfies Bindings;
