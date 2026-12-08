// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { mkdirSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import type { BrowserPage } from '../../tests/src/browser.ts';
import type { Harness } from '../../tests/src/boot.ts';
import { aiReservationIds, mark, script, sent } from '../_support/ai-gateway.ts';
import { funded } from '../_support/email.ts';
import { channelAccount, fresh, texted } from '../_support/messaging.ts';
import { handReview } from '../_support/marketing.ts';
import { person } from '../conversations/people.ts';
import { appPage, openInEditor, shows, until, words } from '../sites/editor-browser.spec.ts';
import { acmeHome } from '../sites/helpers.ts';

const USER = 'Sam';
const WAIT = 30_000;
const PHONE = { width: 390, height: 844 };

type Locator = ReturnType<BrowserPage['getByTestId']>;
type Frame = ReturnType<BrowserPage['frameLocator']>;

export interface Mic {
  loud?: boolean;
  recognition?: boolean;
  deny?: 'NotAllowedError' | 'NotFoundError' | null;
}

export function microphone(mic: Mic = {}): string {
  const cfg = { loud: true, recognition: true, deny: null, ...mic };
  return `(() => {
  const cfg = ${JSON.stringify(cfg)};
  const md = navigator.mediaDevices ?? {};
  if (!navigator.mediaDevices) Object.defineProperty(navigator, 'mediaDevices', { value: md, configurable: true });
  md.getUserMedia = async () => {
    if (cfg.deny) throw new DOMException('Refused', cfg.deny);
    return { getTracks: () => [{ stop() {} }] };
  };
  class Recorder {
    constructor() { this.state = 'inactive'; this.mimeType = 'audio/webm;codecs=opus'; this.ondataavailable = null; this.onstop = null; }
    start() { this.state = 'recording'; }
    stop() {
      if (this.state === 'inactive') return;
      this.state = 'inactive';
      const bytes = new Uint8Array(64); bytes.set([0x1a, 0x45, 0xdf, 0xa3]);
      if (this.ondataavailable) this.ondataavailable({ data: new Blob([bytes], { type: this.mimeType }) });
      setTimeout(() => { if (this.onstop) this.onstop(); }, 0);
    }
  }
  window.MediaRecorder = Recorder;
  class Meter {
    createAnalyser() { return { fftSize: 64, getFloatTimeDomainData(a) { a.fill(cfg.loud ? 0.5 : 0); } }; }
    createMediaStreamSource() { return { connect() {} }; }
    close() { return Promise.resolve(); }
  }
  window.AudioContext = Meter;
  for (const name of ['SpeechRecognition', 'webkitSpeechRecognition']) {
    try { delete window[name]; } catch {}
    Object.defineProperty(window, name, { value: undefined, configurable: true, writable: true });
  }
  window.__ears = [];
  if (cfg.recognition) {
    class Ears {
      constructor() { this.continuous = false; this.interimResults = false; this.lang = ''; this.onresult = null; this.onerror = null; this.started = false; this.ended = false; this.results = []; window.__ears.push(this); }
      start() { this.started = true; }
      stop() { this.ended = true; }
      abort() { this.ended = true; }
    }
    window.SpeechRecognition = Ears;
    window.webkitSpeechRecognition = Ears;
  }
  window.__say = (text, final) => {
    const ear = window.__ears.filter((e) => e.started && !e.ended).pop();
    if (!ear) return false;
    const list = ear.results;
    const at = list.length && !list[list.length - 1].isFinal ? list.length - 1 : list.length;
    list[at] = { transcript: text, isFinal: final };
    list.length = at + 1;
    const results = list.map((r) => Object.assign([{ transcript: r.transcript, confidence: 0.9 }], { isFinal: r.isFinal }));
    if (ear.onresult) ear.onresult({ resultIndex: at, results });
    return true;
  };
  window.__micStandIn = { recognition: typeof window.webkitSpeechRecognition === 'function', ...cfg };
})();`;
}

async function hasRecognition(where: BrowserPage | Locator): Promise<boolean> {
  const read = (): unknown => (globalThis as unknown as { __micStandIn?: { recognition: boolean } }).__micStandIn?.recognition ?? null;
  return ('goto' in where ? await where.evaluate(read) : await where.evaluate(read)) === true;
}

async function say(page: BrowserPage, text: string, final: boolean): Promise<boolean> {
  return (await page.evaluate(`window.__say(${JSON.stringify(text)}, ${String(final)})`)) === true;
}

async function sayIn(editor: Frame, text: string, final: boolean): Promise<boolean> {
  return (await editor.locator('body').evaluate((_, [t, f]) => (globalThis as unknown as { __say(t: string, f: boolean): boolean }).__say(t as string, f as boolean), [text, final] as const)) === true;
}

function posted(page: BrowserPage): string[] {
  const tools: string[] = [];
  page.on('request', (request) => {
    if (request.method() !== 'POST') return;
    const path = new URL(request.url()).pathname;
    const at = path.indexOf('/api/');
    if (at >= 0) tools.push(path.slice(at + '/api/'.length).split('/').join('.'));
  });
  return tools;
}

async function micPage(h: Harness, mic: Mic = {}, size = { width: 1440, height: 950 }) {
  const browser = await h.browser();
  const page = await browser.page({ as: USER, subAccount: 'Acme' });
  await page.setViewportSize(size);
  await page.addInitScript({ content: microphone(mic) });
  return { page, path: (rest: string) => browser.path('Acme', rest), tools: posted(page) };
}

async function holdTranscribe(page: BrowserPage) {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reached = 0;
  await page.route(/\/transcribe(?:\?|$)/, async (route) => {
    reached++;
    await held;
    await route.fallback();
  });
  return {
    release,
    reached: () => reached,
    answered: () => page.waitForResponse((r) => /\/transcribe(?:\?|$)/.test(new URL(r.url()).pathname) && r.request().method() === 'POST', { timeout: WAIT }),
  };
}

function composer(page: BrowserPage, testId: string, input = `${testId}-input`) {
  return {
    input: page.getByTestId(input),
    mic: page.getByTestId(`${testId}-voice`),
    recording: page.getByTestId(`${testId}-recording`),
    time: page.getByTestId(`${testId}-voice-time`),
    cancel: page.getByTestId(`${testId}-voice-cancel`),
    problem: page.getByTestId(`${testId}-voice-problem`),
  };
}
type Composer = ReturnType<typeof composer>;

async function mediaAi(page: BrowserPage, path: (rest: string) => string): Promise<Composer> {
  await page.goto(path('media'));
  await page.getByTestId('media-ai').click({ timeout: WAIT });
  await page.getByTestId('media-ai-dialog').waitFor({ state: 'visible', timeout: WAIT });
  return composer(page, 'media-ai', 'media-ai-prompt');
}

async function assistant(page: BrowserPage, path: (rest: string) => string, how: 'button' | 'keys' = 'button'): Promise<Composer> {
  await page.goto(path('contacts'));
  if (how === 'button') await page.getByTestId('assistant-toggle').click({ timeout: WAIT });
  else {
    await page.waitForLoadState('networkidle');
    await page.keyboard.press('ControlOrMeta+j');
  }
  await page.getByTestId('assistant-input').waitFor({ state: 'visible', timeout: WAIT });
  return composer(page, 'assistant');
}

async function meterLevels(recording: Locator): Promise<number[]> {
  return recording.locator('[style*="--level"], [style*="scaleY"]').evaluateAll((bars) =>
    bars.map((bar) => {
      const style = (bar as unknown as { getAttribute(n: string): string | null }).getAttribute('style') ?? '';
      const m = /--level:\s*([\d.]+)/.exec(style) ?? /scaleY\(([\d.]+)\)/.exec(style);
      return m ? Number(m[1]) : 0;
    }),
  );
}

async function cursor(input: Locator): Promise<{ focused: boolean; start: number; end: number; length: number }> {
  return input.evaluate((el) => {
    const t = el as unknown as { selectionStart: number; selectionEnd: number; value: string; ownerDocument: { activeElement: unknown } };
    return { focused: t.ownerDocument.activeElement === el, start: t.selectionStart, end: t.selectionEnd, length: t.value.length };
  });
}

const value = (input: Locator) => input.inputValue();
const becomes = (input: Locator, want: string, ms = 10_000) => until(async () => (await value(input)) === want, ms);

function shotDir(): string {
  const logs = fileURLToPath(new URL('../../.check/logs/', import.meta.url));
  let newest = '';
  let at = 0;
  try {
    for (const name of readdirSync(logs)) {
      const s = statSync(join(logs, name));
      if (s.isDirectory() && s.mtimeMs > at) {
        at = s.mtimeMs;
        newest = name;
      }
    }
  } catch {
  }
  const dir = join(logs, newest, 'assistant-phone');
  mkdirSync(dir, { recursive: true });
  return dir;
}

async function shoot(page: BrowserPage, name: string): Promise<void> {
  await page.waitForTimeout(300);
  await page.screenshot({ path: join(shotDir(), `dictation-${name}.png`) });
}

async function touchscreen(page: BrowserPage) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  const touches: string[] = [];
  await page.exposeFunction('__touched', (kind: string) => touches.push(kind));
  await page.evaluate("document.addEventListener('touchend', () => window.__touched('touchend'), true)");
  return {
    touches,
    async tap(part: Locator): Promise<void> {
      await part.scrollIntoViewIfNeeded();
      const b = await part.boundingBox();
      if (!b) throw new Error('nothing to tap');
      const point = { x: b.x + b.width / 2, y: b.y + b.height / 2 };
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    },
  };
}

async function coveredInReply(h: Harness, expect: Expect, size: { width: number; height: number }): Promise<string[]> {
  await funded(h, expect);
  await channelAccount(h, expect, 'Acme main number');
  const ada = await person(h, expect, 'Ada Lovelace');
  const { conversation } = await texted(h, expect, ada, fresh('Is Friday free'));
  const found: string[] = [];
  const { page, path } = await micPage(h, {}, size);
  try {
    await page.goto(path(`conversations/${conversation.id}`));
    expect.ok(await shows(page.getByTestId('composer-body'), WAIT), 'the reply box shows');
    await page.getByTestId('composer-body').fill('Hi Ada,');
    const pressed = await page
      .getByTestId('composer-dictate')
      .click({ timeout: 5_000 })
      .then(() => true, () => false);
    if (!pressed) {
      await shoot(page, `4-conversations-reply-mic-${size.width}`);
      found.push(`${size.width}px: the mic cannot be clicked (something covers it) before recording`);
      await page.getByTestId('composer-dictate').dispatchEvent('click');
    }
    expect.ok(await shows(page.getByTestId('composer-dictate-recording'), 10_000), 'the mic records');
    await say(page, 'Friday works', false);
    await page.waitForTimeout(1_200);
    await shoot(page, `4-conversations-reply-recording-${size.width}`);
    for (const [testId, name] of [['composer-dictate', 'Done'], ['composer-dictate-cancel', 'Cancel']] as const) {
      const part = page.getByTestId(testId);
      const top = await part.evaluate((node) => {
        interface Part {
          tagName: string;
          getAttribute(name: string): string | null;
          contains(other: Part): boolean;
          getBoundingClientRect(): { x: number; y: number; width: number; height: number };
        }
        const el = node as unknown as Part;
        const b = el.getBoundingClientRect();
        const doc = (globalThis as unknown as { document: { elementFromPoint(x: number, y: number): Part | null } }).document;
        const hit = doc.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2);
        if (hit === null) return 'nothing';
        if (el === hit || el.contains(hit)) return 'it';
        const id = hit.getAttribute('data-testid');
        return `${hit.tagName.toLowerCase()}${id ? `[${id}]` : ''}`;
      });
      if (top !== 'it') found.push(`${size.width}px: ${name} is covered by ${top}`);
    }
  } finally {
    await page.context().close();
  }
  return found;
}

async function talkInto(expect: Expect, page: BrowserPage, box: Composer, before: string, what: string): Promise<string> {
  expect.ok(await shows(box.input, WAIT), `${what}: the box shows (the page shows: ${await words(page)})`);
  expect.ok(await hasRecognition(page), `${what}: the stand-in's speech recognition is the page's`);
  await box.input.fill(before);
  await box.mic.click({ timeout: WAIT });
  expect.ok(await shows(box.recording, 10_000), `${what}: pressing the mic shows the recording row`);
  expect.ok(/^Done/.test((await box.mic.getAttribute('aria-label')) ?? ''), `${what}: the mic's button now reads Done (${await box.mic.getAttribute('aria-label')})`);
  const join = (live: string) => (before.trim() ? `${before.trimEnd()} ${live}` : live);
  expect.ok(await say(page, 'book the', false), `${what}: the browser is listening`);
  expect.ok(await becomes(box.input, join('book the')), `${what}: the words show as the person talks ('${await value(box.input)}', expected '${join('book the')}')`);
  await say(page, 'book the boiler service', false);
  expect.ok(await becomes(box.input, join('book the boiler service')), `${what}: words still being heard are replaced, not added ('${await value(box.input)}')`);
  await say(page, 'book the boiler service', true);
  await say(page, 'for Tuesday', false);
  const live = 'book the boiler service for Tuesday';
  expect.ok(await becomes(box.input, join(live)), `${what}: settled words stay and new ones follow ('${await value(box.input)}', expected '${join(live)}')`);
  expect.ok(await box.input.evaluate((el) => (el as unknown as { readOnly: boolean }).readOnly), `${what}: the box takes no typing while listening`);
  expect.ok(await until(async () => /^0:0[1-9]$/.test((await box.time.innerText().catch(() => '')).trim()), 5_000), `${what}: the time counts in m:ss (${await box.time.innerText().catch(() => 'none')})`);
  const levels = await meterLevels(box.recording);
  expect.ok(levels.length > 0 && Math.max(...levels) > 0.5, `${what}: the level meter shows someone talking (${JSON.stringify(levels)})`);
  return live;
}

async function done(expect: Expect, page: BrowserPage, box: Composer, want: string, what: string): Promise<void> {
  await box.mic.click();
  expect.ok(await until(async () => (await box.recording.count()) === 0, 5_000), `${what}: Done ends the recording`);
  expect.equal(await value(box.input), want, `${what}: Done leaves the words in the box at once`);
  const c = await cursor(box.input);
  expect.ok(c.focused && c.start === c.length && c.end === c.length, `${what}: the cursor waits after the words (${JSON.stringify(c)})`);
  expect.ok(!(await box.input.evaluate((el) => (el as unknown as { readOnly: boolean }).readOnly)), `${what}: the box is editable again`);
  expect.ok(!/Writing what you said/i.test((await box.input.getAttribute('placeholder')) ?? ''), `${what}: no "Writing what you said" while live words are there`);
  expect.ok(await box.mic.isEnabled(), `${what}: the mic is not held in a loading state`);
  expect.ok(!/working|writing/i.test((await box.mic.getAttribute('aria-label')) ?? ''), `${what}: the mic does not say it is working (${await box.mic.getAttribute('aria-label')})`);
  expect.ok(!(await page.getByText('Working on it').isVisible().catch(() => false)), `${what}: nothing says "Working on it"`);
}

const MODEL = 'Book the boiler service for Tuesday morning.';

const checks: AttackChecks = {
  async 'the AI image box: the words show as the person talks, with the level meter and the time'({ h, expect }) {
    await funded(h, expect);
    const { page, path } = await micPage(h);
    try {
      const box = await mediaAi(page, path);
      await talkInto(expect, page, box, 'A bright photo:', 'the AI image box');
      await box.cancel.click();
    } finally {
      await page.context().close();
    }
  },

  async "the AI image box: Done leaves the live words and sends only the transcription, whose words then replace them"({ h, expect }) {
    await funded(h, expect);
    const { page, path, tools } = await micPage(h);
    try {
      const box = await mediaAi(page, path);
      const hold = await holdTranscribe(page);
      script(h, [{ transcript: MODEL, seconds: 3 }]);
      const m = mark(h);
      const from = tools.length;
      const live = await talkInto(expect, page, box, 'Draw this:', 'the AI image box');
      await done(expect, page, box, `Draw this: ${live}`, 'the AI image box');
      expect.ok(await until(async () => hold.reached() === 1, 10_000), 'the recording goes to be written down once');
      const answered = hold.answered();
      hold.release();
      await answered;
      expect.ok(await becomes(box.input, `Draw this: ${MODEL}`), `the model's words replace the live ones, after what was there ('${await value(box.input)}')`);
      await page.waitForTimeout(1_500);
      expect.equal(sent(h, m).map((c) => c.kind), ['transcribe'], 'the model is asked to transcribe, and nothing else');
      expect.equal(tools.slice(from), ['ai.speech.transcribe'], 'the only change the page sends is the transcription');
      expect.equal(await value(box.input), `Draw this: ${MODEL}`, 'the words stay in the box for the person to send');
      expect.ok(await page.getByTestId('media-ai-dialog').isVisible(), 'the dialog is still open, nothing made');
    } finally {
      await page.context().close();
    }
  },

  async "the AI image box: live words the person changed after Done are not replaced by the model's"({ h, expect }) {
    await funded(h, expect);
    const { page, path } = await micPage(h);
    try {
      const box = await mediaAi(page, path);
      const hold = await holdTranscribe(page);
      script(h, [{ transcript: MODEL, seconds: 3 }]);
      const live = await talkInto(expect, page, box, '', 'the AI image box');
      await done(expect, page, box, live, 'the AI image box');
      expect.ok(await until(async () => hold.reached() === 1, 10_000), 'the recording is on its way to be written down');
      await page.keyboard.type(' at 9am', { delay: 15 });
      const edited = `${live} at 9am`;
      expect.equal(await value(box.input), edited, 'the person adds to the live words');
      const answered = hold.answered();
      hold.release();
      await answered;
      await page.waitForTimeout(1_500);
      expect.equal(await value(box.input), edited, `the person's own change stays; the model's words do not replace it ('${await value(box.input)}')`);
    } finally {
      await page.context().close();
    }
  },

  async 'the AI image box: Cancel puts back exactly what the box held, and nothing is written down'({ h, expect }) {
    await funded(h, expect);
    const { page, path, tools } = await micPage(h);
    try {
      const box = await mediaAi(page, path);
      script(h, [{ transcript: 'This should never be written down.' }]);
      const m = mark(h);
      const holds = await aiReservationIds(h);
      const before = 'A harbour at dusk, \n';
      const from = tools.length;
      await talkInto(expect, page, box, before, 'the AI image box');
      await box.cancel.click();
      expect.ok(await becomes(box.input, before, 5_000), `Cancel puts back exactly what was there (${JSON.stringify(await value(box.input))})`);
      expect.equal(await box.recording.count(), 0, 'the recording row is gone');
      await page.waitForTimeout(1_500);
      expect.equal(await value(box.input), before, 'and nothing comes back later');
      expect.equal(tools.slice(from), [], 'nothing is sent');
      expect.equal(sent(h, m).map((c) => c.kind), [], 'no model is asked');
      expect.equal((await aiReservationIds(h)).filter((id) => !holds.includes(id)), [], 'nothing is held in the Wallet');
    } finally {
      h.fakes.ai.reset();
      await page.context().close();
    }
  },

  async 'the AI image dialog: Esc while recording puts back the text, and the dialog stays open'({ h, expect }) {
    await funded(h, expect);
    const { page, path, tools } = await micPage(h);
    try {
      const box = await mediaAi(page, path);
      const before = 'A harbour at dusk, \n';
      const from = tools.length;
      await talkInto(expect, page, box, before, 'the AI image box');
      await box.input.click();
      await page.keyboard.press('Escape');
      expect.ok(await until(async () => (await box.recording.count()) === 0, 5_000), 'Esc ends the recording');
      expect.ok(await page.getByTestId('media-ai-dialog').isVisible(), 'the dialog stays open');
      expect.ok(await becomes(box.input, before, 5_000), `Esc puts back exactly what was there (${JSON.stringify(await value(box.input).catch(() => 'the box is gone'))})`);
      expect.equal(tools.slice(from), [], 'nothing is sent');
    } finally {
      await page.context().close();
    }
  },

  async "the assistant panel: its mic dictates into the box, Esc puts back the text with the panel open, and nothing is sent until Send"({ h, expect }) {
    await funded(h, expect);
    const { page, path, tools } = await micPage(h);
    try {
      const box = await assistant(page, path);
      const before = 'About Ada: \n';
      await talkInto(expect, page, box, before, 'the panel');
      await box.input.click();
      await page.keyboard.press('Escape');
      expect.ok(await until(async () => (await box.recording.count()) === 0, 5_000), 'Esc ends the recording');
      expect.ok(await becomes(box.input, before, 5_000), `Esc puts back exactly what was there (${JSON.stringify(await value(box.input).catch(() => 'the box is gone'))})`);
      expect.ok(await page.getByTestId('assistant-panel').isVisible(), 'the panel stays open');

      const hold = await holdTranscribe(page);
      script(h, [{ transcript: MODEL, seconds: 3 }]);
      const m = mark(h);
      const from = tools.length;
      const live = await talkInto(expect, page, box, 'Ask Ada:', 'the panel');
      await done(expect, page, box, `Ask Ada: ${live}`, 'the panel');
      const answered = hold.answered();
      hold.release();
      await answered;
      expect.ok(await becomes(box.input, `Ask Ada: ${MODEL}`), `the model's words replace the live ones ('${await value(box.input)}')`);
      await page.waitForTimeout(1_500);
      expect.equal(tools.slice(from), ['ai.speech.transcribe'], 'the only change sent is the transcription: no spoken ask');
      expect.equal(sent(h, m).map((c) => c.kind), ['transcribe'], 'the model is asked to transcribe, and nothing else');
      expect.equal(await page.getByTestId('assistant-turn-user').count(), 0, 'no message shows in the chat');

      script(h, [{ text: 'Booked for Tuesday morning.' }]);
      const asked = page.waitForRequest((r) => r.method() === 'POST' && new URL(r.url()).pathname.endsWith('/assistant/messages/send'), { timeout: WAIT });
      await page.getByTestId('assistant-send').click();
      const body = JSON.parse((await asked).postData() ?? '{}') as { text?: string; audio?: unknown; input?: { text?: string; audio?: unknown } };
      const input = body.input ?? body;
      expect.equal([input.text, input.audio ?? null], [`Ask Ada: ${MODEL}`, null], 'Send sends the words, as text, with no recording');
      expect.ok(await shows(page.getByTestId('assistant-turn-assistant').last().getByText('Booked for Tuesday'), WAIT), 'and the assistant answers');
      await box.input.click();
      await page.keyboard.press('Escape');
      expect.ok(await until(async () => (await page.getByTestId('assistant-panel').count()) === 0, 5_000), 'Esc with nothing recording closes the panel, as before');
    } finally {
      await page.context().close();
    }
  },

  async 'with no speech recognition: "Writing what you said" shows until the model\'s words come, after the typed text'({ h, expect }) {
    await funded(h, expect);
    const { page, path, tools } = await micPage(h, { recognition: false });
    try {
      const box = await mediaAi(page, path);
      expect.ok(await shows(box.input, WAIT), `the box shows (the page shows: ${await words(page)})`);
      expect.ok(!(await hasRecognition(page)) && (await page.evaluate(() => typeof (globalThis as unknown as { webkitSpeechRecognition?: unknown }).webkitSpeechRecognition)) === 'undefined', "the page has no speech recognition, Chromium's own taken away");
      const hold = await holdTranscribe(page);
      script(h, [{ transcript: 'a plumber fixing a sink', seconds: 3 }]);
      const from = tools.length;
      await box.input.fill('');
      await box.mic.click({ timeout: WAIT });
      expect.ok(await shows(box.recording, 10_000), 'pressing the mic records');
      await page.waitForTimeout(600);
      await box.mic.click();
      expect.ok(await until(async () => hold.reached() === 1, 10_000), 'the recording goes to be written down');
      expect.ok(/Writing what you said/i.test((await box.input.getAttribute('placeholder')) ?? ''), `the box says "Writing what you said" meanwhile (${await box.input.getAttribute('placeholder')})`);
      const answered = hold.answered();
      hold.release();
      await answered;
      expect.ok(await becomes(box.input, 'a plumber fixing a sink'), `the model's words are written into the box ('${await value(box.input)}')`);
      expect.ok(!/Writing what you said/i.test((await box.input.getAttribute('placeholder')) ?? ''), 'and the placeholder no longer says so');

      script(h, [{ transcript: 'in a sunny kitchen', seconds: 2 }]);
      await box.mic.click({ timeout: WAIT });
      expect.ok(await shows(box.recording, 10_000), 'the mic records again');
      await page.waitForTimeout(600);
      await box.mic.click();
      expect.ok(await becomes(box.input, 'a plumber fixing a sink in a sunny kitchen', 20_000), `what was said goes after what the box held ('${await value(box.input)}')`);
      expect.equal(tools.slice(from), ['ai.speech.transcribe', 'ai.speech.transcribe'], 'only the transcriptions are sent');
    } finally {
      await page.context().close();
    }
  },

  async 'nothing heard: the box says so and is put back, with no model asked and nothing held'({ h, expect }) {
    await funded(h, expect);
    for (const [where, open] of [
      ['the AI image box', mediaAi],
      ['the panel', (page: BrowserPage, path: (rest: string) => string) => assistant(page, path)],
    ] as const) {
      const { page, path, tools } = await micPage(h, { loud: false });
      try {
        const box = await open(page, path);
        expect.ok(await shows(box.input, WAIT), `${where}: the box shows`);
        script(h, [{ transcript: 'This should never be written down.' }]);
        const m = mark(h);
        const holds = await aiReservationIds(h);
        const before = 'Keep this \n';
        await box.input.fill(before);
        const from = tools.length;
        await box.mic.click({ timeout: WAIT });
        expect.ok(await shows(box.recording, 10_000), `${where}: the mic records`);
        await page.waitForTimeout(800);
        const levels = await meterLevels(box.recording);
        expect.ok(levels.every((l) => l <= 0.2), `${where}: the meter shows silence (${JSON.stringify(levels)})`);
        await box.mic.click();
        expect.ok(await shows(box.problem, 5_000), `${where}: it says nothing was heard`);
        expect.ok(/nothing was heard/i.test(await box.problem.innerText()), `${where}: in those words (${await box.problem.innerText()})`);
        expect.equal(await value(box.input), before, `${where}: the box holds what it held`);
        await page.waitForTimeout(1_500);
        expect.equal(tools.slice(from), [], `${where}: nothing is sent`);
        expect.equal(sent(h, m).map((c) => c.kind), [], `${where}: no model is asked`);
        expect.equal((await aiReservationIds(h)).filter((id) => !holds.includes(id)), [], `${where}: nothing is held in the Wallet`);
      } finally {
        h.fakes.ai.reset();
        await page.context().close();
      }
    }
  },

  async 'a blocked microphone, or none, each says so and the box is kept'({ h, expect }) {
    await funded(h, expect);
    for (const [deny, said] of [
      ['NotAllowedError', /microphone is blocked/i],
      ['NotFoundError', /no microphone/i],
    ] as const) {
      for (const [where, open] of [
        ['the AI image box', mediaAi],
        ['the panel', (page: BrowserPage, path: (rest: string) => string) => assistant(page, path)],
      ] as const) {
        const { page, path, tools } = await micPage(h, { deny });
        try {
          const box = await open(page, path);
          expect.ok(await shows(box.input, WAIT), `${where}: the box shows`);
          await box.input.fill('Typed words');
          const from = tools.length;
          await box.mic.click({ timeout: WAIT });
          expect.ok(await shows(box.problem, 5_000), `${where}, ${deny}: a short message shows`);
          const text = await box.problem.innerText();
          expect.ok(said.test(text), `${where}, ${deny}: it says ${String(said)} (${text})`);
          expect.equal(await box.recording.count(), 0, `${where}, ${deny}: nothing records`);
          expect.equal(await value(box.input), 'Typed words', `${where}, ${deny}: the box is kept`);
          expect.equal(tools.slice(from), [], `${where}, ${deny}: nothing is sent`);
        } finally {
          await page.context().close();
        }
      }
    }
  },

  async 'on a phone: the panel and the AI image box dictate by touch'({ h, expect }) {
    await funded(h, expect);
    const { page, path, tools } = await micPage(h, {}, PHONE);
    try {
      const box = await assistant(page, path, 'keys');
      const touch = await touchscreen(page);
      expect.ok(await hasRecognition(page), 'the stand-in took');
      await box.input.fill('Ask Ada:');
      const from = tools.length;
      await touch.tap(box.mic);
      expect.ok(await shows(box.recording, 10_000), `a tap on the mic records (touches: ${touch.touches.join(', ')})`);
      expect.ok(touch.touches.length > 0, 'by touch');
      await say(page, 'book the boiler service', true);
      await say(page, 'for Tuesday', false);
      expect.ok(await becomes(box.input, 'Ask Ada: book the boiler service for Tuesday'), `the words show as the person talks ('${await value(box.input)}')`);
      await page.waitForTimeout(1_200);
      await shoot(page, '1-panel-recording');
      const b = await box.recording.boundingBox();
      expect.ok(b !== null && b.x >= 0 && b.x + b.width <= PHONE.width + 0.5, `the recording row fits the phone's width (${JSON.stringify(b)})`);
      const hold = await holdTranscribe(page);
      script(h, [{ transcript: MODEL, seconds: 3 }]);
      await touch.tap(box.mic);
      expect.ok(await until(async () => (await box.recording.count()) === 0, 5_000), 'a tap on Done ends the recording');
      expect.equal(await value(box.input), 'Ask Ada: book the boiler service for Tuesday', 'the words stay in the box');
      await shoot(page, '2-panel-done');
      const answered = hold.answered();
      hold.release();
      await answered;
      expect.ok(await becomes(box.input, `Ask Ada: ${MODEL}`), `the model's words replace them ('${await value(box.input)}')`);
      await touch.tap(box.mic);
      expect.ok(await shows(box.recording, 10_000), 'a tap records again');
      await say(page, 'and Friday too', false);
      expect.ok(await becomes(box.input, `Ask Ada: ${MODEL} And Friday too`), `the new words show ('${await value(box.input)}')`);
      await touch.tap(box.cancel);
      expect.ok(await becomes(box.input, `Ask Ada: ${MODEL}`, 5_000), `a tap on Cancel puts the box back ('${await value(box.input)}')`);
      await page.waitForTimeout(800);
      expect.equal(tools.slice(from), ['ai.speech.transcribe'], 'only the transcription is sent');
      await page.keyboard.press('Escape');

      const image = await mediaAi(page, path);
      await image.input.fill('A bright photo:');
      await touch.tap(image.mic);
      expect.ok(await shows(image.recording, 10_000), 'in the AI image box, a tap on the mic records');
      await say(page, 'a plumber fixing a sink', false);
      expect.ok(await becomes(image.input, 'A bright photo: a plumber fixing a sink'), 'the words show');
      await page.waitForTimeout(1_200);
      await shoot(page, '3-ai-image-recording');
      await touch.tap(image.mic);
      expect.ok(await until(async () => (await image.recording.count()) === 0, 5_000), 'a tap on Done ends it');
      expect.equal(await value(image.input), 'A bright photo: a plumber fixing a sink', 'the words stay');
    } finally {
      await page.context().close();
    }
  },

  async 'the Conversations reply: dictation appends, Done leaves the words, the model replaces them, Cancel puts the box back, nothing is sent'({ h, expect }) {
    await funded(h, expect);
    await channelAccount(h, expect, 'Acme main number');
    const ada = await person(h, expect, 'Ada Lovelace');
    const { conversation } = await texted(h, expect, ada, fresh('Can you come Tuesday'));
    const { page, path, tools } = await micPage(h);
    try {
      await page.goto(path(`conversations/${conversation.id}`));
      await reply(h, expect, page, tools, page.getByTestId('composer-body'), 'composer-dictate', 'the Conversations reply', () => h.fakes.sms.sent.length, 'event');
      expect.equal(tools.filter((t) => /send/.test(t)), [], 'no message is sent');
    } finally {
      await page.context().close();
    }
  },

  async "the Conversations reply at 1440px: while recording, Done and Cancel can be pressed (nothing covers them)"({ h, expect }) {
    expect.equal(await coveredInReply(h, expect, { width: 1440, height: 950 }), [], 'the mic, Done and Cancel are the topmost thing at their middle, so a click reaches them');
  },

  async "the Conversations reply on a phone (390px): the mic, Done and Cancel can be tapped (nothing covers them)"({ h, expect }) {
    expect.equal(await coveredInReply(h, expect, PHONE), [], 'the mic, Done and Cancel are the topmost thing at their middle, so a tap reaches them');
  },

  async 'the review reply: dictation appends, Done leaves the words, the model replaces them, Cancel puts the box back, nothing is posted'({ h, expect }) {
    await funded(h, expect);
    const author = `Grace ${Date.now().toString(36)}`;
    await handReview(h, expect, { rating: 4, body: 'Quick and friendly, a little late.', author });
    const { page, path, tools } = await micPage(h);
    try {
      await page.goto(path('reputation/reviews'));
      const card = page.getByTestId(`review-${author}`);
      expect.ok(await shows(card, WAIT), `the review shows (the page shows: ${await words(page)})`);
      await card.getByTestId('review-reply-open').click({ timeout: WAIT });
      await reply(h, expect, page, tools, card.getByTestId('review-reply-text'), 'review-reply-dictate', 'the review reply', () => 0);
      expect.equal(tools.filter((t) => t.startsWith('reviews.')), [], 'no reply is posted or saved');
    } finally {
      await page.context().close();
    }
  },

  async "the site editor's Ask AI: the words show as the person talks, Done leaves them, its own transcription replaces them, Cancel and Esc put the box back"({ h, expect }) {
    await funded(h, expect);
    const site = await acmeHome(h, expect);
    const { page, at } = await appPage(h, USER);
    await page.addInitScript({ content: microphone() });
    const tools = posted(page);
    try {
      const { editor } = await openInEditor(expect, page, at, site, h);
      const panel = editor.getByRole('complementary').filter({ hasText: 'Ask AI' });
      expect.ok(await shows(panel, 15_000), `the 'Ask AI' panel shows (the editor shows: ${await words(editor)})`);
      expect.ok(await hasRecognition(editor.locator('body')), "the stand-in took in the editor's frame");
      const box = panel.locator('textarea');
      const speak = panel.getByRole('button', { name: 'Speak', exact: true });
      const doneButton = panel.getByRole('button', { name: /^Done/ });
      const cancel = panel.getByRole('button', { name: /^Cancel/ });
      expect.ok(await shows(speak, 15_000), `the box has a mic named Speak (the panel shows: ${await words(panel)})`);

      const hold = await holdTranscribe(page);
      script(h, [{ transcript: 'say open on Sundays too, from ten', seconds: 2 }]);
      const m = mark(h);
      await box.fill('Make the hero');
      const from = tools.length;
      await speak.click();
      expect.ok(await shows(doneButton, 10_000), 'pressing Speak records (a Done button shows)');
      expect.ok(await sayIn(editor, 'say open', false), 'the browser listens in the editor');
      expect.ok(await becomes(box, 'Make the hero say open'), `the words show as the person talks ('${await value(box)}')`);
      await sayIn(editor, 'say open on Sundays too', false);
      expect.ok(await becomes(box, 'Make the hero say open on Sundays too'), `still-heard words are replaced ('${await value(box)}')`);
      await page.waitForTimeout(1_200);
      expect.ok(/^0:0[1-9]$/.test((await panel.getByTestId('ed-ask-voice-time').innerText().catch(() => '')).trim()), `the time counts in m:ss (${await panel.getByTestId('ed-ask-recording').innerText().catch(() => 'none')})`);
      expect.ok((await meterLevels(panel.getByTestId('ed-ask-recording'))).some((l) => l > 0.5), 'the level meter shows someone talking');
      await doneButton.click();
      expect.ok(await shows(speak, 5_000), 'Done ends the recording');
      expect.equal(await value(box), 'Make the hero say open on Sundays too', 'Done leaves the live words in the box');
      expect.ok(!/Writing/i.test((await box.getAttribute('placeholder')) ?? '') && (await speak.isEnabled()), 'with no loading state');
      const answered = hold.answered();
      hold.release();
      await answered;
      expect.ok(await becomes(box, 'Make the hero say open on Sundays too, from ten'), `the model's words replace the live ones ('${await value(box)}')`);
      await page.waitForTimeout(1_500);
      expect.equal(sent(h, m).map((c) => c.kind), ['transcribe'], 'the model is asked to transcribe, and nothing else');
      expect.equal(tools.slice(from), ['sites.editor.transcribe'], 'the only change sent is the editor\'s own transcription');

      const before = 'Make the hero calmer, \n';
      for (const how of ['Cancel', 'Esc'] as const) {
        await box.fill(before);
        const sentFrom = tools.length;
        await speak.click();
        expect.ok(await shows(doneButton, 10_000), `${how}: Speak records`);
        await sayIn(editor, 'and greener', false);
        expect.ok(await becomes(box, 'Make the hero calmer, and greener'), `${how}: the words show ('${await value(box)}')`);
        if (how === 'Cancel') await cancel.click();
        else {
          await box.click();
          await page.keyboard.press('Escape');
        }
        expect.ok(await shows(speak, 5_000), `${how} ends the recording`);
        expect.ok(await becomes(box, before, 5_000), `${how} puts back exactly what was there (${JSON.stringify(await value(box))})`);
        expect.ok(await panel.isVisible(), `${how}: the Ask AI panel stays`);
        expect.equal(tools.slice(sentFrom), [], `${how}: nothing is sent`);
      }
    } finally {
      await page.context().close();
    }
  },

  async "the reply boxes' recording shows a level meter and the time"({ h, expect }) {
    await funded(h, expect);
    await channelAccount(h, expect, 'Acme main number');
    const ada = await person(h, expect, 'Ada Lovelace');
    const { conversation } = await texted(h, expect, ada, fresh('Is Friday free'));
    const { page, path } = await micPage(h);
    try {
      await page.goto(path(`conversations/${conversation.id}`));
      const body = page.getByTestId('composer-body');
      expect.ok(await shows(body, WAIT), 'the reply box shows');
      await page.getByTestId('composer-dictate').click({ timeout: WAIT });
      const recording = page.getByTestId('composer-dictate-recording');
      expect.ok(await shows(recording, 10_000), 'the mic records');
      await page.waitForTimeout(1_200);
      expect.ok(/\b0:0[1-9]\b/.test(await recording.innerText()), `the time counts in m:ss (${await recording.innerText()})`);
      const levels = await meterLevels(recording);
      expect.ok(levels.length > 0 && Math.max(...levels) > 0.5, `a level meter shows someone talking, as in every AI box (${JSON.stringify(levels)})`);
    } finally {
      await page.context().close();
    }
  },

  async 'the reply box: words typed while listening are not lost to the next live words'({ h, expect }) {
    await funded(h, expect);
    await channelAccount(h, expect, 'Acme main number');
    const ada = await person(h, expect, 'Ada Lovelace');
    const { conversation } = await texted(h, expect, ada, fresh('Is Friday free'));
    const { page, path } = await micPage(h);
    try {
      await page.goto(path(`conversations/${conversation.id}`));
      const body = page.getByTestId('composer-body');
      expect.ok(await shows(body, WAIT), 'the reply box shows');
      await body.fill('Hi Ada,');
      await page.getByTestId('composer-dictate').click({ timeout: WAIT });
      expect.ok(await shows(page.getByTestId('composer-dictate-recording'), 10_000), 'the mic records');
      await say(page, 'Friday works', true);
      expect.ok(await becomes(body, 'Hi Ada, Friday works'), `the words show ('${await value(body)}')`);
      const typable = !(await body.evaluate((el) => (el as unknown as { readOnly: boolean }).readOnly));
      if (typable) {
        await body.click();
        await page.keyboard.press('End');
        await page.keyboard.type(' (call first)', { delay: 15 });
      }
      await say(page, 'at ten', false);
      await page.waitForTimeout(500);
      const now = await value(body);
      expect.ok(!typable || now.includes('(call first)'), `the box takes typing while listening, and the next live words throw it away ('${now}')`);
    } finally {
      await page.context().close();
    }
  },

  async 'the review reply: after Done the cursor waits after the words'({ h, expect }) {
    await funded(h, expect);
    const author = `Grace ${Date.now().toString(36)}`;
    await handReview(h, expect, { rating: 4, body: 'Quick and friendly.', author });
    const { page, path } = await micPage(h);
    try {
      await page.goto(path('reputation/reviews'));
      const card = page.getByTestId(`review-${author}`);
      expect.ok(await shows(card, WAIT), 'the review shows');
      await card.getByTestId('review-reply-open').click({ timeout: WAIT });
      const body = card.getByTestId('review-reply-text');
      await body.fill('Thank you,');
      await page.getByTestId('review-reply-dictate').click({ timeout: WAIT });
      await say(page, 'see you soon', false);
      expect.ok(await becomes(body, 'Thank you, see you soon'), 'the words show');
      await page.getByTestId('review-reply-dictate').click();
      expect.ok(await until(async () => { const c = await cursor(body); return c.focused && c.start === c.length; }, 1_000), `the cursor is in the box after the words within a second (${JSON.stringify(await cursor(body))})`);
      await page.keyboard.type(' again', { delay: 15 });
      expect.equal(await value(body), 'Thank you, see you soon again', 'what is typed right after Done goes after the dictated words');
    } finally {
      await page.context().close();
    }
  },

  async "the site editor's Ask AI: after Done the cursor waits after the words"({ h, expect }) {
    await funded(h, expect);
    const site = await acmeHome(h, expect);
    const app = await appPage(h, USER);
    await app.page.addInitScript({ content: microphone() });
    try {
      const { editor } = await openInEditor(expect, app.page, app.at, site, h);
      const panel = editor.getByRole('complementary').filter({ hasText: 'Ask AI' });
      const box = panel.locator('textarea');
      expect.ok(await shows(box, 15_000), 'the Ask AI box shows');
      await box.fill('Make the hero');
      await panel.getByRole('button', { name: 'Speak', exact: true }).click();
      await sayIn(editor, 'say open on Sundays', false);
      expect.ok(await becomes(box, 'Make the hero say open on Sundays'), 'the words show');
      await panel.getByRole('button', { name: /^Done/ }).click();
      expect.ok(await until(async () => { const c = await cursor(box); return c.focused && c.start === c.length; }, 1_000), `the cursor is in the box after the words within a second (${JSON.stringify(await cursor(box))})`);
      await app.page.keyboard.type(' too', { delay: 15 });
      expect.equal(await value(box), 'Make the hero say open on Sundays too', 'what is typed right after Done goes after the dictated words');
    } finally {
      await app.page.context().close();
    }
  },

  async 'the review reply and the editor: nothing heard and a blocked microphone each say so, with the box kept and nothing written down'({ h, expect }) {
    await funded(h, expect);
    const site = await acmeHome(h, expect);
    const author = `Grace ${Date.now().toString(36)}`;
    await handReview(h, expect, { rating: 4, body: 'Quick and friendly.', author });
    for (const [mic, said] of [
      [{ loud: false } as Mic, /nothing was heard/i],
      [{ deny: 'NotAllowedError' } as Mic, /microphone is blocked/i],
    ] as const) {
      const what = mic.deny ? 'a blocked microphone' : 'nothing heard';
      const { page, path, tools } = await micPage(h, mic);
      try {
        await page.goto(path('reputation/reviews'));
        const card = page.getByTestId(`review-${author}`);
        expect.ok(await shows(card, WAIT), 'the review shows');
        await card.getByTestId('review-reply-open').click({ timeout: WAIT });
        const body = card.getByTestId('review-reply-text');
        await body.fill('Thank you, \n');
        const from = tools.length;
        await page.getByTestId('review-reply-dictate').click({ timeout: WAIT });
        if (!mic.deny) {
          expect.ok(await shows(page.getByTestId('review-reply-dictate-recording'), 10_000), `the review reply, ${what}: the mic records`);
          await page.waitForTimeout(800);
          await page.getByTestId('review-reply-dictate').click();
        }
        expect.ok(await until(async () => said.test(await card.innerText()), 5_000), `the review reply, ${what}: says so (the card shows: ${(await card.innerText()).replace(/\s+/g, ' ').slice(0, 300)})`);
        expect.equal(await value(body), 'Thank you, \n', `the review reply, ${what}: the box is kept`);
        await page.waitForTimeout(1_000);
        expect.equal(tools.slice(from).filter((t) => t.endsWith('transcribe')), [], `the review reply, ${what}: nothing is written down`);
      } finally {
        await page.context().close();
      }
      const app = await appPage(h, USER);
      await app.page.addInitScript({ content: microphone(mic) });
      const editorTools = posted(app.page);
      try {
        const { editor } = await openInEditor(expect, app.page, app.at, site, h);
        const panel = editor.getByRole('complementary').filter({ hasText: 'Ask AI' });
        const box = panel.locator('textarea');
        expect.ok(await shows(box, 15_000), 'the Ask AI box shows');
        await box.fill('Make the hero calmer, \n');
        const from = editorTools.length;
        await panel.getByRole('button', { name: 'Speak', exact: true }).click();
        if (!mic.deny) {
          const doneButton = panel.getByRole('button', { name: /^Done/ });
          expect.ok(await shows(doneButton, 10_000), `the editor, ${what}: Speak records`);
          await app.page.waitForTimeout(800);
          await doneButton.click();
        }
        const alert = panel.getByTestId('ed-ask-voice-problem').filter({ hasText: said });
        expect.ok(await shows(alert, 5_000), `the editor, ${what}: says so (the panel shows: ${await words(panel)})`);
        expect.equal(await value(box), 'Make the hero calmer, \n', `the editor, ${what}: the box is kept`);
        await app.page.waitForTimeout(1_000);
        expect.equal(editorTools.slice(from).filter((t) => t.endsWith('transcribe')), [], `the editor, ${what}: nothing is written down`);
      } finally {
        await app.page.context().close();
      }
    }
  },

  async 'with no speech recognition, words typed while "Writing what you said" shows are kept and what was said is still written'({ h, expect }) {
    await funded(h, expect);
    const { page, path } = await micPage(h, { recognition: false });
    try {
      const box = await mediaAi(page, path);
      expect.ok(await shows(box.input, WAIT), 'the box shows');
      const hold = await holdTranscribe(page);
      script(h, [{ transcript: 'over the harbour at dusk', seconds: 2 }]);
      await box.mic.click({ timeout: WAIT });
      expect.ok(await shows(box.recording, 10_000), 'the mic records');
      await page.waitForTimeout(600);
      await box.mic.click();
      expect.ok(await until(async () => hold.reached() === 1, 10_000), 'the recording is on its way to be written down');
      await box.input.pressSequentially('A sunset', { delay: 20 });
      const answered = hold.answered();
      hold.release();
      await answered;
      await page.waitForTimeout(1_500);
      const now = await value(box.input);
      expect.ok(now.includes('A sunset'), `the words typed meanwhile are kept ('${now}')`);
      expect.ok(now.includes('over the harbour at dusk'), `and what was said, the only words of it there are, is written too ('${now}')`);
    } finally {
      await page.context().close();
    }
  },
};

async function reply(h: Harness, expect: Expect, page: BrowserPage, tools: string[], body: Locator, testId: string, what: string, outbox: () => number, pressing: 'click' | 'event' = 'click'): Promise<void> {
  const press = (part: Locator) => (pressing === 'click' ? part.click({ timeout: WAIT }) : part.dispatchEvent('click'));
  expect.ok(await shows(body, WAIT), `${what}: the box shows (the page shows: ${await words(page)})`);
  expect.ok(await hasRecognition(page), `${what}: the stand-in took`);
  const mic = page.getByTestId(testId);
  const recording = page.getByTestId(`${testId}-recording`);
  const cancel = page.getByTestId(`${testId}-cancel`);
  const out = outbox();
  const hold = await holdTranscribe(page);
  script(h, [{ transcript: 'Tuesday at nine works, see you then.', seconds: 3 }]);
  const m = mark(h);
  await body.fill('Hi Ada,');
  const from = tools.length;
  await mic.click({ timeout: WAIT });
  expect.ok(await shows(recording, 10_000), `${what}: pressing the mic records`);
  expect.ok(/^Done/.test((await mic.getAttribute('aria-label')) ?? ''), `${what}: the button reads Done (${await mic.getAttribute('aria-label')})`);
  await say(page, 'Tuesday', false);
  expect.ok(await becomes(body, 'Hi Ada, Tuesday'), `${what}: the words show after what was typed ('${await value(body)}')`);
  await say(page, 'Tuesday at nine works', false);
  expect.ok(await becomes(body, 'Hi Ada, Tuesday at nine works'), `${what}: still-heard words are replaced, not added ('${await value(body)}')`);
  await page.waitForTimeout(1_200);
  expect.ok(/\b0:0[1-9]\b/.test(await recording.innerText()), `${what}: the time counts in m:ss (${await recording.innerText()})`);
  await press(mic);
  expect.ok(await until(async () => (await recording.count()) === 0, 5_000), `${what}: Done ends the recording`);
  expect.equal(await value(body), 'Hi Ada, Tuesday at nine works', `${what}: Done leaves the words in the box`);
  expect.ok(await mic.isEnabled(), `${what}: with no loading state while live words are there`);
  const answered = hold.answered();
  hold.release();
  await answered;
  expect.ok(await becomes(body, 'Hi Ada, Tuesday at nine works, see you then.'), `${what}: the model's words replace the live ones ('${await value(body)}')`);
  await page.waitForTimeout(1_500);
  expect.equal(sent(h, m).map((c) => c.kind), ['transcribe'], `${what}: the model is asked to transcribe, and nothing else`);
  expect.equal(tools.slice(from).filter((t) => t.endsWith('transcribe')), ['ai.speech.transcribe'], `${what}: the recording is written down once`);
  expect.equal(outbox(), out, `${what}: nothing leaves for the Contact`);

  const before = 'Hi Ada, \n';
  for (const how of ['Cancel', 'Esc'] as const) {
    await body.fill(before);
    const sentFrom = tools.length;
    await mic.click({ timeout: WAIT });
    expect.ok(await shows(recording, 10_000), `${what}, ${how}: the mic records`);
    await say(page, 'and Friday', false);
    expect.ok(await becomes(body, 'Hi Ada, and Friday'), `${what}, ${how}: the words show ('${await value(body)}')`);
    if (how === 'Cancel') await press(cancel);
    else {
      await body.click();
      await page.keyboard.press('Escape');
    }
    expect.ok(await until(async () => (await recording.count()) === 0, 5_000), `${what}: ${how} ends the recording`);
    expect.ok(await becomes(body, before, 5_000), `${what}: ${how} puts back exactly what was there (${JSON.stringify(await value(body))})`);
    expect.equal(tools.slice(sentFrom).filter((t) => t.endsWith('transcribe')), [], `${what}, ${how}: nothing is written down`);
  }
}

export default checks;
