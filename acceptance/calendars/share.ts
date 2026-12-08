// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { matchesDefaultQrPng } from '../../tests/src/acceptance/qr.ts';
import type { StepContext } from '../../tests/src/acceptance/types.ts';
import type { BrowserPage } from '../../tests/src/browser.ts';
import { open } from '../_support/sites.ts';
import type { Calendar } from '../_support/calendars.ts';

type Ctx = Pick<StepContext, 'h' | 'expect'>;

async function sharing({ h, expect }: Ctx, cal: Calendar, as: string, use: (page: BrowserPage, url: URL) => Promise<void>) {
  const brand = h.world.brands.find(b => b.name === 'Harbor Digital');
  if (!brand) throw new Error('The Acme fixture is missing its Brand');
  const url = new URL(cal.link, `https://${brand.host}`);
  const browser = await h.browser();
  const page = await browser.page({ as, subAccount: 'Acme', host: brand.host });
  try {
    const listed = page.waitForResponse(r => new URL(r.url()).pathname === '/api/calendars/list');
    await page.goto(new URL(browser.path('Acme', 'calendars/settings'), url.origin).href);
    const body = await (await listed).json() as { data: { calendars: { id: string }[] } };
    const index = body.data.calendars.findIndex(c => c.id === cal.id);
    expect.ok(index >= 0, 'the chosen Calendar appears in Settings');
    const row = page.getByTestId('calendar-row').nth(index);
    expect.equal(await row.getAttribute('data-name'), cal.name, 'the staff member opens the named Calendar');
    await row.getByTestId('calendar-share').click();
    expect.equal(await page.getByTestId('share-link-url').inputValue(), url.href, 'the permanent link is on this Calendar’s Brand host');
    await use(page, url);
  } finally {
    await page.context().close();
  }
}

export async function embedOnOutsideSite(ctx: Ctx, calendar: Calendar) {
  const { h, expect } = ctx;
  await sharing(ctx, calendar, 'Acme Admin', async (page, permanent) => {
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: permanent.origin });
    await page.getByTestId('share-tab-embed').click();
    await page.getByTestId('share-embed-copy').click();
    const code = await page.evaluate<string>('navigator.clipboard.readText()');
    expect.equal(code, await page.getByTestId('share-embed-code').inputValue(), 'Copy places the displayed embed code on the clipboard');
    const outside = 'https://studio-calendar.example/appointments';
    const web = await h.browser();
    const guest = await web.page({ host: permanent.host });
    try {
      await guest.route(outside, route => route.fulfill({ contentType: 'text/html', body: `<!doctype html><title>Studio appointments</title>${code}` }));
      await guest.goto(outside);
      const frame = guest.locator('iframe');
      const address = new URL((await frame.getAttribute('src')) ?? '');
      expect.equal([address.origin, address.pathname, address.searchParams.get('embed')], [permanent.origin, permanent.pathname, '1'], 'the copied code contains an absolute URL for the published Brand page');
      const title = guest.frameLocator('iframe').getByTestId('booking-calendar-name');
      await title.waitFor();
      expect.equal(await title.innerText(), calendar.name, 'the visitor sees the chosen Calendar inside the outside site');
      expect.equal(guest.url(), outside, 'the visitor remains on the outside site');
    } finally {
      await guest.context().close();
    }
  });
}

export async function downloadQr(ctx: Ctx, calendar: Calendar) {
  const { h, expect } = ctx;
  await sharing(ctx, calendar, 'Sam', async (page, permanent) => {
    await page.getByTestId('share-tab-qr').click();
    await page.getByTestId('share-qr-make').click();
    const file = page.waitForEvent('download');
    const rendered = page.waitForResponse(r => new URL(r.url()).pathname === '/api/links/qr/render' && new URL(r.url()).searchParams.get('format') === 'png');
    await page.getByTestId('share-qr-png').click();
    const download = await file;
    expect.equal(download.suggestedFilename(), `${calendar.name}.png`, 'Sam downloads a PNG named for the Calendar');
    const stream = await download.createReadStream();
    if (!stream) throw new Error('The Calendar QR download had no file');
    const bytes: Buffer[] = [];
    for await (const chunk of stream) bytes.push(Buffer.from(chunk));
    const png = Buffer.concat(bytes);
    const body = await (await rendered).json() as { data: { contentType: string; contentBase64: string; encodes: string } };
    expect.equal(body.data.contentType, 'image/png', 'the QR renderer returned a PNG');
    expect.ok(png.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) && png.toString('base64') === body.data.contentBase64, 'the saved file contains those QR pixels');
    expect.ok(await matchesDefaultQrPng(png, body.data.encodes), 'the downloaded pixels encode the address the visitor scans');
    const scanned = await open(h, body.data.encodes);
    expect.ok(scanned.status >= 300 && scanned.status < 400, 'a visitor scanning the QR gets a redirect');
    expect.equal(scanned.response.headers.get('location'), permanent.href, 'scanning opens the permanent Brand address');
    const guest = await (await h.browser()).page({ host: permanent.host });
    try {
      await guest.goto(permanent.href);
      expect.equal(await guest.getByTestId('booking-calendar-name').innerText(), calendar.name, 'the QR destination opens the chosen booking page');
    } finally {
      await guest.context().close();
    }
  });
}
