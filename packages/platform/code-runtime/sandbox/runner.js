// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

/* global Deno */

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function writeAll(bytes) {
  let at = 0;
  while (at < bytes.length) at += Deno.stdout.writeSync(bytes.subarray(at));
}

const stdin = Deno.stdin.readable.getReader();
let buffered = '';
let scanned = 0;

async function nextLine() {
  for (;;) {
    const at = buffered.indexOf('\n', scanned);
    if (at !== -1) {
      const line = buffered.slice(0, at);
      buffered = buffered.slice(at + 1);
      scanned = 0;
      return line;
    }
    scanned = buffered.length;
    const { value, done } = await stdin.read();
    if (done) return null;
    buffered += decoder.decode(value, { stream: true });
  }
}

const first = await nextLine();
if (first === null) Deno.exit(70);
const run = JSON.parse(first);
const { nonce, limits } = run;

const secretForms = [...new Set(Object.values(run.secrets).filter((v) => typeof v === 'string' && v.length >= 4).flatMap((v) => [v, JSON.stringify(v).slice(1, -1)]))].sort((a, b) => b.length - a.length);
const mask = (text) => secretForms.reduce((t, v) => t.split(v).join('•••'), String(text));

const report = (message) => writeAll(encoder.encode(`${nonce} ${JSON.stringify(message)}\n`));

const { default: nodeProcess } = await import('node:process');
const cpuMs = () => {
  const { user, system } = nodeProcess.cpuUsage();
  return (user + system) / 1000;
};

function utf8Bytes(text) {
  let bytes = 0;
  for (let at = 0; at < text.length; at++) {
    const unit = text.charCodeAt(at);
    if (unit < 0x80) bytes += 1;
    else if (unit < 0x800) bytes += 2;
    else if (unit >= 0xd800 && unit <= 0xdbff && at + 1 < text.length && (text.charCodeAt(at + 1) & 0xfc00) === 0xdc00) {
      bytes += 4;
      at++;
    } else bytes += 3;
  }
  return bytes;
}

async function hideServerPaths(own, noNodeThreads) {
  for (const name of ['caches', 'CacheStorage', 'Cache']) Reflect.deleteProperty(globalThis, name);
  Object.defineProperty(Deno, 'execPath', { value: () => 'deno', writable: false, configurable: false });
  const { default: nodeProcess } = await import('node:process');
  nodeProcess.execPath = 'deno';
  nodeProcess.title = 'deno';
  nodeProcess.argv.splice(0, nodeProcess.argv.length, 'deno');
  if (noNodeThreads) {
    const { Worker: NodeWorker } = nodeProcess.getBuiltinModule('node:worker_threads');
    Object.setPrototypeOf(NodeWorker, function refused() {
      throw new Deno.errors.NotCapable('node:worker_threads is not available here: a Worker starts only from a Blob, through URL.createObjectURL.');
    });
    Object.freeze(NodeWorker);
  }
  const RealWorker = globalThis.Worker;
  const createUrl = URL.createObjectURL.bind(URL);
  const blobs = new Map();
  URL.createObjectURL = (blob) => {
    const url = createUrl(blob);
    if (blob instanceof Blob) blobs.set(url, blob);
    return url;
  };
  function Worker(specifier, options) {
    if (new.target === undefined) throw new TypeError("Failed to construct 'Worker': Please use the 'new' operator.");
    const blob = blobs.get(String(specifier));
    if (blob === undefined) throw new Deno.errors.NotCapable('A Worker here starts only from a Blob, through URL.createObjectURL.');
    const url = createUrl(new Blob([`await (${own})(${JSON.stringify(own)}, ${noNodeThreads === true});\n`, blob], { type: 'application/javascript' }));
    return Reflect.construct(RealWorker, [url, options], new.target === Worker ? RealWorker : new.target);
  }
  Worker.prototype = RealWorker.prototype;
  Object.defineProperty(RealWorker.prototype, 'constructor', { value: Worker, writable: false, enumerable: false, configurable: false });
  globalThis.Worker = Worker;
}
const HIDE_SERVER_PATHS = `await (${hideServerPaths})(${JSON.stringify(String(hideServerPaths))}, ${run.nodeThreads === false});\n`;

const WORKER = `
const pending = new Map();
let seq = 0;
const post = self.postMessage.bind(self);
const ask = (t, payload) => new Promise((resolve, reject) => {
  const id = ++seq;
  pending.set(id, { resolve, reject });
  post({ t, id, ...payload });
});
const utf8Bytes = ${utf8Bytes};
const failure = (error) => Object.assign(new Error(String(error && error.message || error)),
  error && error.code ? { code: error.code } : {},
  Array.isArray(error?.fields) ? { fields: error.fields } : {});
const show = (value) => (typeof value === 'string' ? value : Deno.inspect(value, { depth: 4, colors: false }));
const print = (...args) => post({ t: 'print', line: args.map(show).join(' ') });
for (const name of ['log', 'info', 'warn', 'error', 'debug', 'trace']) console[name] = print;
const toBase64 = (bytes) => { let s = ''; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return btoa(s); };
const fromBase64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  const body = request.body ? new Uint8Array(await request.arrayBuffer()) : null;
  const headers = [];
  request.headers.forEach((value, key) => headers.push([key, value]));
  const answer = await ask('fetch', { url: request.url, method: request.method, headers, body: body ? toBase64(body) : null });
  const empty = [101, 103, 204, 205, 304].includes(answer.status);
  return new Response(empty ? null : fromBase64(answer.body), { status: answer.status, statusText: answer.statusText, headers: answer.headers });
};
const tools = Object.freeze({ call: (name, input) => ask('call', { tool: String(name), input: input === undefined ? {} : input }) });
self.onmessage = async (event) => {
  const message = event.data;
  if (message.t === 'reply') {
    const waiting = pending.get(message.id);
    pending.delete(message.id);
    if (!waiting) return;
    if (message.ok) waiting.resolve(message.value);
    else waiting.reject(failure(message.error));
    return;
  }
  if (message.t !== 'start') return;
  try {
    const main = (0, eval)(message.source + '\\n;(typeof main === "function" ? main : undefined)');
    if (typeof main !== 'function') throw new Error('The code has no function main(inputs, tools, secrets).');
    const result = await main(message.inputs, tools, Object.freeze({ ...message.secrets }));
    if (result !== undefined && (result === null || typeof result !== 'object' || Array.isArray(result))) throw new Error('main must return an object of outputs, such as { score: 50 }.');
    const json = JSON.stringify(result ?? {});
    const size = utf8Bytes(json);
    if (size > message.outputBytes) throw Object.assign(new Error('output'), { tooLarge: size });
    post({ t: 'end', ok: true, json });
  } catch (error) {
    if (error && error.tooLarge) post({ t: 'end', ok: false, limit: 'output', size: error.tooLarge });
    else post({ t: 'end', ok: false, error: error instanceof Error ? (error.name && error.name !== 'Error' ? error.name + ': ' : '') + error.message : String(error) });
  }
};
`;

const printed = [];
let printedBytes = 0;
let cut = 0;
let finished = false;

const worker = new Worker(URL.createObjectURL(new Blob([HIDE_SERVER_PATHS, WORKER], { type: 'application/javascript' })), { type: 'module' });
const started = performance.now();

function finish(end) {
  if (finished) return;
  finished = true;
  worker.terminate();
  clearTimeout(timer);
  clearInterval(watch);
  if (cut > 0) printed.push(`… ${cut} more printed lines were cut`);
  report({ t: 'end', ...end, printed, cpuMs: cpuMs(), wallMs: performance.now() - started });
  Deno.exit(0);
}

const timer = setTimeout(() => finish({ ok: false, limit: 'time' }), limits.timeMs);
const watch = setInterval(() => {
  if (Deno.memoryUsage().rss > limits.memoryBytes) finish({ ok: false, limit: 'memory' });
  else report({ t: 'cpu', cpuMs: cpuMs() });
}, limits.pollMs);

worker.onmessage = (event) => {
  const message = event.data;
  if (finished || message === null || typeof message !== 'object') return;
  if (message.t === 'print') {
    const line = mask(message.line).slice(0, limits.lineBytes);
    if (printed.length < limits.printLines && printedBytes + line.length <= limits.printBytes) {
      printed.push(line);
      printedBytes += line.length;
    } else cut++;
  } else if (message.t === 'fetch' || message.t === 'call') {
    if (!Number.isInteger(message.id)) return;
    const { t, id, ...rest } = message;
    report({ t, id, ...rest });
  } else if (message.t === 'end') {
    if (message.ok === true && typeof message.json === 'string') {
      const size = utf8Bytes(message.json);
      if (size > limits.outputBytes) finish({ ok: false, limit: 'output', size });
      else finish({ ok: true, json: message.json });
    } else if (message.limit === 'output') finish({ ok: false, limit: 'output', size: Number(message.size) || 0 });
    else finish({ ok: false, error: mask(message.error ?? 'The code failed.').slice(0, limits.errorBytes) });
  }
};
worker.onerror = (event) => {
  event.preventDefault();
  finish({ ok: false, error: mask(event.message ?? 'The code failed.').slice(0, limits.errorBytes) });
};

const source = run.source.replace(/^(\s*)export\s+(?:default\s+)?(?=(?:async\s+)?function\b|class\b|const\b|let\b|var\b)/gm, '$1');

worker.postMessage({ t: 'start', source, inputs: run.inputs, secrets: run.secrets, outputBytes: limits.outputBytes });

for (;;) {
  const line = await nextLine();
  if (line === null) break;
  if (finished) continue;
  try {
    const reply = JSON.parse(line);
    worker.postMessage({ t: 'reply', id: reply.id, ok: reply.ok === true, value: reply.value, error: reply.error });
  } catch {
  }
}
