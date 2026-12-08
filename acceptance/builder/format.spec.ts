// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { lacking } from '../_support/platform.ts';
import * as BR from '../contracts/brands.ts';
import { harborDigital, owner } from '../_support/brands.ts';
import { call, done, forbidden, mentions, refused, rest, withRole } from '../_support/crm.ts';
import { B, brandPrimary } from './helpers.ts';

export const uses: BindingFile['uses'] = {
  'builder.format.read.ac1': ['brands.theme.get'],
  'builder.format.read.ac6': ['brands.theme.get', 'brands.update', 'brands.list'],
};

const typesOf = (list: { components: { type: string }[] }): string[] => list.components.map((one) => one.type);

export default {
  'builder.format.read.ac1': async ({ h, expect }) => {
    const primary = await brandPrimary(h, expect);
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      const format = await done(expect, d, B.FormatGet, {}, `reading the page format over ${d.surface}`);
      expect.equal(format.current, B.FORMAT_VERSION, 'the current version');
      expect.ok(format.supported.includes(format.current), 'the current version is supported');
      expect.equal([...format.kinds].sort(), ['email', 'print', 'web'], 'three kinds: web, email and print');
      const names = format.tokens.map((t) => t.name);
      for (const token of B.TOKENS) expect.ok(names.includes(token), `the token ${token} is listed`);
      expect.equal(format.tokens.find((t) => t.name === 'colour.primary')?.value?.toLowerCase(), primary, "the main colour is Harbor Digital's");
    }
  },
  'builder.format.read.ac2': async ({ h, expect }) => {
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      const list = await done(expect, d, B.ComponentsList, { kind: 'email' }, `listing the email-safe components over ${d.surface}`);
      expect.equal(list.kind, 'email', 'the email-safe set');
      const types = typesOf(list);
      for (const type of B.EMAIL_SAFE) expect.ok(types.includes(type), `${type} is email-safe`);
      for (const type of B.NEVER_IN_EMAIL) expect.ok(!types.includes(type), `${type} is not in the email-safe set`);
      for (const [type, props] of Object.entries(B.PROPS)) {
        const info = list.components.find((one) => one.type === type);
        if (!info) continue;
        for (const prop of props) expect.ok(info.props.some((p) => p.name === prop && p.required), `${type} takes ${prop}, required`);
      }
      const button = list.components.find((one) => one.type === 'button');
      expect.ok(button?.props.some((p) => p.token === 'colour.primary') === true, "a button's colour defaults to the main colour token");
      expect.ok(list.components.filter((one) => one.children).map((one) => one.type).includes('columns'), 'columns hold children');
    }
  },
  'builder.format.read.ac3': async ({ h, expect }) => {
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      const list = await done(expect, d, B.ComponentsList, { kind: 'print' }, `listing the print-safe components over ${d.surface}`);
      const types = typesOf(list);
      for (const type of B.PRINT_SAFE) expect.ok(types.includes(type), `${type} is print-safe`);
      for (const type of ['page-header', 'page-footer']) expect.ok(list.components.find((one) => one.type === type)?.children === true, `${type} holds children`);
      expect.ok(list.components.find((one) => one.type === 'field')?.props.some((p) => p.name === 'path' && p.required) === true, 'a Record field names its path');
    }
  },
  'builder.format.read.ac4': async ({ h, expect }) => {
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      const message = refused(expect, await d.call(B.ComponentsList.name, { kind: 'fax' }), 'invalid_input', `listing the components of "fax" over ${d.surface}`, 'kind');
      mentions(expect, message, ['web', 'email', 'print'], 'the refusal names the kinds there are');
    }
  },
  'builder.format.read.ac5': async ({ h, expect }) => {
    await withRole(h, 'Kim', lacking('builder', ['view']), async () => {
      for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) {
        forbidden(expect, await call(d, B.FormatGet, {}), `reading the page format over ${d.surface}`);
        forbidden(expect, await call(d, B.ComponentsList, { kind: 'email' }), `listing the email-safe components over ${d.surface}`);
      }
    });
  },
  'builder.format.read.ac6': async ({ h, expect }) => {
    const brand = await harborDigital(h, expect);
    const before = brand.colours;
    const next = before.primary.toLowerCase() === '#123abc' ? '#abc123' : '#123abc';
    await done(expect, owner(h), BR.BrandUpdate, { id: brand.id, colours: { ...before, primary: next } }, "the Owner changing Harbor Digital's main colour");
    try {
      const format = await done(expect, rest(h, 'Sam'), B.FormatGet, {}, 'reading the page format in Acme');
      expect.equal(format.tokens.find((t) => t.name === 'colour.primary')?.value?.toLowerCase(), next, 'the main colour token is the new colour');
    } finally {
      await done(expect, owner(h), BR.BrandUpdate, { id: brand.id, colours: before }, "putting Harbor Digital's colour back");
    }
  },
  'builder.format.read.ac7': async ({ h, expect }) => {
    const assistant = h.assistant('Sam', { subAccount: 'Acme' }).driver('mcp');
    const sam = rest(h, 'Sam');
    const format = await done(expect, assistant, B.FormatGet, {}, 'the assistant reading the page format');
    expect.equal(format, await done(expect, sam, B.FormatGet, {}, 'Sam reading the page format'), 'the same format a User reads');
    const print = await done(expect, assistant, B.ComponentsList, { kind: 'print' }, 'the assistant listing the print-safe components');
    expect.equal(print, await done(expect, sam, B.ComponentsList, { kind: 'print' }, 'Sam listing the print-safe components'), 'the same components a User lists');
  },
} satisfies Bindings;
