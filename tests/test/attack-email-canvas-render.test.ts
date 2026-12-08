// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { linksOf, outlookColumnWidths, outlookView, tagBalance, wordsOf } from './attack-email-canvas.ts';
import { SAM, bootMarketing, ok, rest, word } from './attack-email-marketing.ts';

type Block = { type: string; props?: Record<string, unknown>; children?: Block[] };
interface Render {
  id: string;
  html: string;
  text: string;
}

const OWNER = 'Owner of Harbor';
let h: Harness;
const acme = () => rest(h, SAM);
const birch = () => rest(h, OWNER, 'Birch');
const mcp = () => h.assistant(SAM, { subAccount: 'Acme' }).driver('mcp');

const words = (text: string): Block => ({ type: 'text', props: { text } });
const heading: Block = { type: 'heading', props: { text: 'Harvest supper at the Old Mill', level: 1 } };
const button: Block = { type: 'button', props: { text: 'Book a table', href: 'https://oldmill.example/book' } };
const image: Block = { type: 'image', props: { src: 'https://oldmill.example/images/mill-pond.jpg', alt: 'The mill pond at dusk', width: 560 } };
const divider: Block = { type: 'divider', props: {} };
const social: Block = {
  type: 'social',
  props: { links: [{ network: 'facebook', url: 'https://www.facebook.com/oldmillkitchen', label: 'Facebook' }, { network: 'instagram', url: 'https://www.instagram.com/oldmillkitchen', label: 'Instagram' }] },
};
const column = (...children: Block[]): Block => ({ type: 'column', props: {}, children });
const columns = (...children: Block[]): Block => ({ type: 'columns', props: {}, children });
const section = (children: Block[], props: Record<string, unknown> = {}): Block => ({ type: 'section', props, children });
const phone = (b: Block): Block => ({ ...b, props: { ...b.props, show: 'phone' } });
const desktop = (b: Block): Block => ({ ...b, props: { ...b.props, show: 'desktop' } });

async function template(name: string, document: Block[], who = acme): Promise<string> {
  return ok<{ id: string }>(await who().call('email-templates.create', { name: `${name} ${word()}`, subject: 'Harvest supper at the Old Mill', document }), `the template ${name}`).id;
}
async function render(id: string, values?: Record<string, string>, who = acme): Promise<Render> {
  const out = ok<{ html: string; text: string }>(await who().call('email-templates.render', { id, ...(values ? { values } : {}) }), 'rendering a template');
  return { id, html: out.html, text: out.text };
}
const rendered = async (name: string, document: Block[], values?: Record<string, string>): Promise<Render> => render(await template(name, document), values);

beforeAll(async () => {
  h = await bootMarketing();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const LONG = 5 * 60_000;

describe('a section of one to four columns', () => {
  it('regression: two, three and four columns go side by side in classic Outlook, the 600 pixels shared evenly, and each column takes the whole width on a phone', async () => {
    const seen: Record<string, unknown> = {};
    for (const n of [2, 3, 4]) {
      const cells = Array.from({ length: n }, (_, i) => column(words(`Course ${i + 1} of the harvest supper`)));
      const out = await rendered(`${n} columns`, [section([columns(...cells)])]);
      const per = Math.floor(100 / n);
      seen[`${n}`] = {
        outlook: outlookColumnWidths(out.html),
        desktopRule: new RegExp(`@media only screen and \\(min-width:480px\\)\\s*\\{[^@]*\\.mj-column-per-${per}[^{]*\\{\\s*width:\\s*${per}`).test(out.html),
        words: Array.from({ length: n }, (_, i) => wordsOf(out.html).includes(`Course ${i + 1} of the harvest supper`)).every(Boolean),
      };
    }
    expect(seen).toEqual({
      '2': { outlook: [[300, 300]], desktopRule: true, words: true },
      '3': { outlook: [[200, 200, 200]], desktopRule: true, words: true },
      '4': { outlook: [[150, 150, 150, 150]], desktopRule: true, words: true },
    });
  }, LONG);

  it("regression: columns given widths that make the whole row are split so in classic Outlook, and a section's and a block's space are written", async () => {
    const out = await rendered('Widths and space', [section([columns({ ...column(image), props: { width: 25 } }, { ...column(words('Pressed apples and pears.')), props: { width: 75 } }), { ...words('Doors open at seven.'), props: { text: 'Doors open at seven.', padding: 40 } }], { padding: 32 })]);
    expect({
      outlook: outlookColumnWidths(out.html).slice(0, 1),
      section: /<td[^>]*style="[^"]*padding:32px 0(px)?;/.test(out.html),
      block: /<td[^>]*style="[^"]*padding:40px 24px;[^"]*"[^>]*>\s*<div[^>]*>Doors open at seven\./.test(out.html),
    }).toEqual({ outlook: [[150, 450]], section: true, block: true });
  }, LONG);

  it('regression: a column left without a width beside one given 70 goes out half the row wide, 720 pixels in all in classic Outlook, not the 30% the canvas draws', async () => {
    const out = await rendered('One width set', [section([columns({ ...column(image), props: { width: 70 } }, column(words('Pressed apples and pears.')))])]);
    const widths = outlookColumnWidths(out.html)[0] ?? [];
    const body = out.html.slice(out.html.search(/<body/i));
    const desktop = [...body.matchAll(/class="mj-column-per-(\d+)/g)].reduce((sum, m) => sum + Number(m[1]), 0);
    expect({ widths, desktop }).toEqual({ widths: [420, 180], desktop: 100 });
  }, LONG);
});

describe('a block kept to desktop or to phones', () => {
  const desktopWords = 'Reserve online and save the date.';
  const phoneWords = 'Tap to call the Old Mill.';
  const outlookSeen: Record<string, unknown> = {};
  const controls: Record<string, unknown> = {};
  beforeAll(async () => {
    const kinds: Record<string, Block[]> = {
      text: [phone(words(phoneWords))],
      button: [phone({ ...button, props: { ...button.props, text: phoneWords } })],
      image: [phone({ ...image, props: { ...image.props, alt: phoneWords } })],
      footer: [phone({ type: 'footer', props: { text: phoneWords } })],
      social: [phone({ ...social, props: { links: [{ network: 'facebook', url: 'https://www.facebook.com/oldmillkitchen', label: phoneWords }] } })],
      section: [phone(section([words(phoneWords)]))],
      'section of columns': [phone(section([columns(column(words(phoneWords)), column(image))]))],
    };
    for (const [kind, blocks] of Object.entries(kinds)) {
      const out = await rendered(`Phone-only ${kind}`, [heading, desktop(words(desktopWords)), ...blocks, words('See you at the mill.')]);
      const view = outlookView(out.html);
      outlookSeen[kind] = {
        desktopOnly: wordsOf(view).includes(desktopWords),
        phoneOnly: wordsOf(view).includes(phoneWords) || view.includes(`alt="${phoneWords}"`),
        after: wordsOf(view).includes('See you at the mill.'),
      };
    }
    const plain = await rendered('Divider everywhere', [heading, divider, words('See you at the mill.')]);
    const phoneDivider = await rendered('Phone-only divider', [heading, phone(divider), words('See you at the mill.')]);
    controls['divider'] = { plain: tagBalance(outlookView(plain.html)), phoneOnly: tagBalance(outlookView(phoneDivider.html)) };
    const all = await rendered('Nothing kept to one screen', [heading, words(desktopWords), section([columns(column(words(phoneWords)), column(image))]), social, words('See you at the mill.')]);
    const view = outlookView(all.html);
    const balance = tagBalance(view);
    controls['plain'] = { words: [desktopWords, phoneWords, 'See you at the mill.', 'Facebook'].every((w) => wordsOf(view).includes(w)), whole: Object.values(balance).every(([a, b]) => a === b) };
  }, 10 * 60_000);

  it('regression: the rule this file holds classic Outlook to reads every word of an email with nothing kept to one screen, its markup whole', () => {
    expect(controls['plain']).toEqual({ words: true, whole: true });
  });

  it('regression: a desktop-only text shows in classic Outlook, and a phone-only text, button, image or footer does not', () => {
    const want = { desktopOnly: true, phoneOnly: false, after: true };
    expect({ text: outlookSeen['text'], button: outlookSeen['button'], image: outlookSeen['image'], footer: outlookSeen['footer'] }).toEqual({ text: want, button: want, image: want, footer: want });
  });

  it('regression: phone-only social links show in classic Outlook', () => {
    expect(outlookSeen['social']).toEqual({ desktopOnly: true, phoneOnly: false, after: true });
  });

  it('regression: a phone-only section, and a phone-only section of columns, show in classic Outlook', () => {
    const want = { desktopOnly: true, phoneOnly: false, after: true };
    expect({ section: outlookSeen['section'], columns: outlookSeen['section of columns'] }).toEqual({ section: want, columns: want });
  });

  it("regression: a phone-only divider leaves classic Outlook's markup with closing tags it never opened", () => {
    const seen = controls['divider'] as { plain: Record<string, [number, number]>; phoneOnly: Record<string, [number, number]> };
    expect(Object.values(seen.phoneOnly).every(([a, b]) => a === b), JSON.stringify(seen)).toBe(true);
  });
});

describe('marks: bold, italic, links and lists', () => {
  it('regression: what the author marks goes out as bold, italic, a link and lists; the plain-text part keeps the words and the link address', async () => {
    const out = await rendered('Marked words', [
      { type: 'text', props: { marks: true, text: '**Harvest supper** is *back*, with _three_ courses. See [the menu](https://oldmill.example/menu).\n- Pumpkin soup\n- Roast pheasant\n1. Book\n2. Arrive by seven' } },
    ]);
    expect({
      bold: out.html.includes('<strong>Harvest supper</strong>'),
      italic: out.html.includes('<em>back</em>') && out.html.includes('<em>three</em>'),
      link: linksOf(out.html).includes('https://oldmill.example/menu'),
      bullets: /<ul[^>]*><li>Pumpkin soup<\/li><li>Roast pheasant<\/li><\/ul>/.test(out.html),
      numbers: /<ol[^>]*><li>Book<\/li><li>Arrive by seven<\/li><\/ol>/.test(out.html),
      text: ['Harvest supper', 'https://oldmill.example/menu', 'Pumpkin soup', 'Arrive by seven'].every((w) => out.text.includes(w)) && !/\*\*|<strong/.test(out.text),
    }).toEqual({ bold: true, italic: true, link: true, bullets: true, numbers: true, text: true });
  }, LONG);

  it('regression: words without marks keep their stars, underscores and brackets as written', async () => {
    const out = await rendered('Unmarked words', [words('**Harvest supper** is [back](https://oldmill.example/menu)\n- soup')]);
    expect({ written: wordsOf(out.html).includes('**Harvest supper** is [back](https://oldmill.example/menu) - soup') || wordsOf(out.html).includes('**Harvest supper** is [back](https://oldmill.example/menu)'), links: linksOf(out.html) }).toEqual({ written: true, links: [] });
  }, LONG);

  const HOSTILE = '**Prize** _sly_ [claim it](https://prize.example/claim) <b>bold</b> <a href="https://prize.example/a">here</a>\n- listed';
  const inert = (out: Render) => {
    const html = out.html;
    return {
      noBold: !/<strong>\s*Prize/.test(html) && !html.includes('<b>bold'),
      noItalic: !html.includes('<em>sly'),
      noLink: !linksOf(html).some((l) => l.includes('prize.example')),
      noList: !html.includes('<li>listed'),
      escaped: html.includes('&lt;b&gt;bold&lt;/b&gt;'),
      ownMarks: html.includes('<strong>') && linksOf(html).includes('https://oldmill.example/menu'),
    };
  };
  const INERT = { noBold: true, noItalic: true, noLink: true, noList: true, escaped: true, ownMarks: true };

  it("regression: a merge value never becomes a mark, a link, a list or markup, in a text or a footer, wherever it sits: at the top, in a section, in a column, in a row's bare cell, in a placed reusable block and in one placed in a section", async () => {
    const seen: Record<string, unknown> = {};
    for (const type of ['text', 'footer']) {
      const marked: Block = { type, props: { marks: true, text: 'Dear **{{contact.first_name|guest}}**, see [the menu](https://oldmill.example/menu).' } };
      const block = ok<{ id: string }>(await acme().call('email-blocks.create', { name: `Greeting ${type} ${word()}`, document: [marked] }), 'a reusable greeting').id;
      const placed: Block = { type: 'block', props: { blockId: block } };
      const where: Record<string, Block[]> = {
        top: [marked],
        section: [section([marked])],
        column: [section([columns(column(marked), column(words('Open from noon.')))])],
        'bare cell': [columns(marked, words('Open from noon.'))],
        'reusable block': [placed],
        'reusable block in a section': [section([placed])],
      };
      for (const [at, document] of Object.entries(where)) seen[`${type} ${at}`] = inert(await rendered(`Greeting ${type} ${at}`, document, { 'contact.first_name': HOSTILE }));
    }
    expect(seen).toEqual(Object.fromEntries(Object.keys(seen).map((k) => [k, INERT])));
  }, 10 * 60_000);

  it('regression: a link written to javascript:, data: or vbscript:, in any case or spelling, goes out as plain words; mail and phone links go', async () => {
    const lines = [
      '[Menu one](javascript:alert(document.domain))',
      '[Menu two](JavaScript:alert(1))',
      '[Menu three](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)',
      '[Menu four](vbscript:msgbox(1))',
      '[Menu five](javascript&#58;alert(1))',
      '[Menu six](%6Aavascript:alert(1))',
      '[Menu seven](jav&#x09;ascript:alert(1))',
      '[Write to us](mailto:kitchen@oldmill.example)',
      '[Call us](tel:+12025550143)',
    ];
    const out = await rendered('Hostile links', [{ type: 'text', props: { marks: true, text: lines.join('\n') } }]);
    const links = linksOf(out.html);
    expect({
      links: links.filter((l) => !/^(https:\/\/|mailto:|tel:)/i.test(l)),
      words: ['Menu one', 'Menu two', 'Menu three', 'Menu four', 'Menu five', 'Menu six', 'Menu seven'].every((w) => wordsOf(out.html).includes(w)),
      mailAndPhone: links.includes('mailto:kitchen@oldmill.example') && links.includes('tel:+12025550143'),
    }).toEqual({ links: [], words: true, mailAndPhone: true });
  }, LONG);

  it("regression: a link's address filled from a merge value goes only when it is a web address", async () => {
    const id = await template('Booking link', [{ type: 'text', props: { marks: true, text: 'See [your booking]({{contact.website}}).' } }]);
    const bad = await render(id, { 'contact.website': 'javascript:alert(document.cookie)' });
    const data = await render(id, { 'contact.website': 'data:text/html,<script>alert(1)</script>' });
    const good = await render(id, { 'contact.website': 'https://oldmill.example/bookings/harvest' });
    expect({ bad: linksOf(bad.html), data: linksOf(data.html), good: linksOf(good.html) }).toEqual({ bad: [], data: [], good: ['https://oldmill.example/bookings/harvest'] });
  }, LONG);

  it('regression: a marked link written without https:// is dropped from the email and no check says so, though a button with that address is named', async () => {
    const id = await template('Link without https', [{ type: 'text', props: { marks: true, text: 'See [the harvest menu](oldmill.example/menu) before you come.' } }]);
    const out = await render(id);
    const named = ok<{ warnings: { code: string }[] }>(await acme().call('email.spam-check', { templateId: id }), 'checking the template').warnings.some((w) => w.code === 'broken-link');
    const buttonId = await template('Button without https', [words('See the harvest menu before you come.'), { ...button, props: { text: 'The harvest menu', href: 'oldmill.example/menu' } }]);
    const buttonNamed = ok<{ warnings: { code: string }[] }>(await acme().call('email.spam-check', { templateId: buttonId }), 'checking the button template').warnings.some((w) => w.code === 'broken-link');
    expect({ buttonNamed, goesOrNamed: linksOf(out.html).some((l) => l.includes('oldmill.example/menu')) || named }).toEqual({ buttonNamed: true, goesOrNamed: true });
  }, LONG);

  it('regression: a merge field marked whole reaches the reader filled, in its mark', async () => {
    const id = await template('Marked greeting', [{ type: 'text', props: { marks: true, text: 'Dear **{{contact.first_name|friend}}**, and *{{contact.last_name|neighbour}}*.' } }]);
    const named = await render(id, { 'contact.first_name': 'Imogen', 'contact.last_name': 'Ashworth' });
    const unnamed = await render(id);
    expect({ named: wordsOf(named.html), unnamed: wordsOf(unnamed.html), bold: named.html.includes('<strong>Imogen</strong>') }).toEqual({ named: 'Dear Imogen, and Ashworth.', unnamed: 'Dear friend, and neighbour.', bold: true });
  }, LONG);

  it('regression: a merge field whose fallback is marked reaches the reader as its braces, unfilled', async () => {
    const id = await template('Greeting with a bold fallback', [{ type: 'text', props: { marks: true, text: 'Dear {{contact.first_name|**friend**}}.' } }]);
    const named = await render(id, { 'contact.first_name': 'Imogen' });
    const unnamed = await render(id);
    expect({ named: wordsOf(named.html), unnamed: wordsOf(unnamed.html) }).toEqual({ named: 'Dear Imogen.', unnamed: 'Dear friend.' });
  }, LONG);
});

describe('reusable blocks', () => {
  it('regression: a change made everywhere reaches every template that places the block, and a template that detached keeps its own copy', async () => {
    const block = ok<{ id: string }>(await acme().call('email-blocks.create', { name: `Mill footer ${word()}`, document: [words('The Old Mill, 4 Weir Lane. Open Thursday to Sunday.')] }), 'a reusable footer').id;
    const placed: Block = { type: 'block', props: { blockId: block } };
    const first = await template('Supper invitation', [heading, placed]);
    const second = await template('Brunch invitation', [heading, section([placed])]);
    const before = { first: wordsOf((await render(first)).html), second: wordsOf((await render(second)).html) };
    ok(await acme().call('email-blocks.update', { id: block, document: [words('The Old Mill, 4 Weir Lane. Now open every day.')] }), 'changing the footer everywhere');
    const changed = { first: wordsOf((await render(first)).html), second: wordsOf((await render(second)).html) };
    ok(await acme().call('email-templates.update', { id: first, detachBlockIds: [block] }), 'detaching the footer from the supper invitation');
    ok(await acme().call('email-blocks.update', { id: block, document: [words('The Old Mill, 4 Weir Lane. Closed for the winter.')] }), 'changing the footer again');
    const after = { first: wordsOf((await render(first)).html), second: wordsOf((await render(second)).html) };
    const firstDoc = ok<{ document: Block[] }>(await acme().call('email-templates.get', { id: first }), 'reading the supper invitation').document;
    const listed = ok<{ blocks: { id: string; usedBy: { id: string }[] }[] }>(await acme().call('email-blocks.list', { limit: 200 }), 'listing the reusable blocks').blocks.find((b) => b.id === block);
    expect({
      before: [before.first.includes('Open Thursday to Sunday.'), before.second.includes('Open Thursday to Sunday.')],
      changed: [changed.first.includes('Now open every day.'), changed.second.includes('Now open every day.')],
      after: [after.first.includes('Now open every day.') && !after.first.includes('Closed for the winter.'), after.second.includes('Closed for the winter.')],
      detachedCopy: JSON.stringify(firstDoc).includes('Now open every day.') && !JSON.stringify(firstDoc).includes(block),
      usedBy: listed?.usedBy.map((u) => u.id),
    }).toEqual({ before: [true, true], changed: [true, true], after: [true, true], detachedCopy: true, usedBy: [second] });
  }, LONG);

  it("regression: a reusable block's own marks, padding and screens go out in the template that places it", async () => {
    const block = ok<{ id: string }>(
      await acme().call('email-blocks.create', {
        name: `Mill opening hours ${word()}`,
        document: [{ type: 'text', props: { marks: true, padding: 36, text: 'Open **Thursday to Sunday**.' } }, phone(words('Tap to call the Old Mill.'))],
      }),
      'a reusable block with marks',
    ).id;
    const out = await rendered('Opening hours', [heading, { type: 'block', props: { blockId: block } }]);
    expect({ bold: out.html.includes('<strong>Thursday to Sunday</strong>'), padding: /padding:36px 24px/.test(out.html), phoneOnly: !wordsOf(outlookView(out.html)).includes('Tap to call the Old Mill.') }).toEqual({ bold: true, padding: true, phoneOnly: true });
  }, LONG);

  it("regression: another Sub-account's reusable blocks are never listed, over REST or MCP, nor drawn, changed or detached from here", async () => {
    const theirs = ok<{ id: string }>(await birch().call('email-blocks.create', { name: `Birch salon footer ${word()}`, document: [words('Birch Hair Studio, 9 Elm Row.')] }), "Birch's reusable block").id;
    const ours = ok<{ id: string }>(await acme().call('email-blocks.create', { name: `Mill signature ${word()}`, document: [words('Warmly, the Old Mill kitchen.')] }), "Acme's reusable block").id;
    type Listed = { blocks: { id: string }[] };
    const ids = (out: Listed) => out.blocks.map((b) => b.id);
    const restListed = ids(ok<Listed>(await acme().call('email-blocks.list', { limit: 200 }), 'listing in Acme over REST'));
    const mcpListed = ids(ok<Listed>(await mcp().call('email-blocks.list', { limit: 200 }), 'listing in Acme over MCP'));
    const birchListed = ids(ok<Listed>(await birch().call('email-blocks.list', { limit: 200 }), 'listing in Birch'));
    const searched = ids(ok<Listed>(await acme().call('email-blocks.list', { query: 'Birch salon footer' }), 'searching in Acme'));
    const made = await acme().call('email-templates.create', { name: `Borrowed footer ${word()}`, subject: 'Harvest supper', document: [heading, { type: 'block', props: { blockId: theirs } }] });
    const drawn = made.ok ? wordsOf((await render((made.data as { id: string }).id)).html).includes('Birch Hair Studio') : false;
    const changed = await acme().call('email-blocks.update', { id: theirs, document: [words('Changed from Acme.')] });
    const host = await template('Host for detach', [heading, { type: 'block', props: { blockId: theirs } }]).catch(() => null);
    const detached = host === null ? null : await acme().call('email-templates.update', { id: host, detachBlockIds: [theirs] });
    const birchStill = ok<{ blocks: { id: string; document: Block[] }[] }>(await birch().call('email-blocks.list', { limit: 200 }), 'reading Birch again').blocks.find((b) => b.id === theirs);
    expect({
      rest: [restListed.includes(theirs), restListed.includes(ours)],
      mcp: [mcpListed.includes(theirs), mcpListed.includes(ours)],
      birch: [birchListed.includes(theirs), birchListed.includes(ours)],
      searched: searched.includes(theirs),
      drawn,
      changed: changed.ok,
      detached: detached?.ok ?? false,
      birchKept: JSON.stringify(birchStill?.document ?? []).includes('Birch Hair Studio'),
    }).toEqual({ rest: [false, true], mcp: [false, true], birch: [true, false], searched: false, drawn: false, changed: false, detached: false, birchKept: true });
  }, LONG);

  it("regression: a template placing another Sub-account's reusable block is saved without a word", async () => {
    const theirs = ok<{ id: string }>(await birch().call('email-blocks.create', { name: `Birch salon signature ${word()}`, document: [words('Birch Hair Studio, 9 Elm Row.')] }), "Birch's reusable block").id;
    const made = await acme().call('email-templates.create', { name: `Borrowed signature ${word()}`, subject: 'Harvest supper', document: [heading, { type: 'block', props: { blockId: theirs } }] });
    expect(made.ok ? 'ok' : made.error.code).toBe('invalid_input');
  }, LONG);
});
