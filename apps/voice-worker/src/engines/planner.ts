// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { llm } from '@livekit/agents';
import { GoogleAuth } from 'google-auth-library';

const STILL_MS = 2_500;
const ROUNDS = 2;
const US_MS = 4_000;

export const TALKER_RULES = [
  'You are the voice of this call, and a planner decides for you. You may greet, say who you are, ask their first name, make small talk and read back what they said.',
  'For times, a booking, a change, or anything you are not sure of: say one short line ("Let me check"), then call ask_planner with what they need, and say what it answers in your own words, never adding a time, a date or a fact it did not give.',
  'If it answers that it is still checking, say that briefly, then call ask_planner again with the same need.',
].join('\n');

interface Spec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface PlannerDeps {
  instructions: string;
  tools: Spec[];
  run: (name: string, input: Record<string, unknown>) => Promise<Record<string, unknown>>;
  heard: () => { role: 'user' | 'model'; text: string }[];
  timeline: (line: Record<string, unknown>) => void;
  project: string;
  env: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
}

type Part = { text?: string; functionCall?: { name: string; args?: Record<string, unknown> }; functionResponse?: { name: string; response: Record<string, unknown> } };

let fileAuth: { file: string; auth: GoogleAuth } | undefined;

export async function accessToken(env: NodeJS.ProcessEnv, send: typeof fetch): Promise<string> {
  const given = env['GOOGLE_OAUTH_ACCESS_TOKEN'];
  if (given) return given;
  const file = env['GOOGLE_APPLICATION_CREDENTIALS'];
  if (file) {
    if (fileAuth?.file !== file) fileAuth = { file, auth: new GoogleAuth({ keyFilename: file, scopes: ['https://www.googleapis.com/auth/cloud-platform'] }) };
    const token = await fileAuth.auth.getAccessToken();
    if (!token) throw new Error('Google application credentials returned no Vertex access token.');
    return token;
  }
  const answer = await send('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token', { headers: { 'Metadata-Flavor': 'Google' } });
  return ((await answer.json()) as { access_token: string }).access_token;
}

async function plan(deps: PlannerDeps, need: string): Promise<string> {
  const model = deps.env['VOICE_PLANNER_MODEL'] ?? 'gemini-3.6-flash';
  const send = deps.fetch ?? fetch;
  const us = `https://aiplatform.us.rep.googleapis.com/v1/projects/${deps.project}/locations/us/publishers/google/models/${model}:generateContent`;
  const global = `https://aiplatform.googleapis.com/v1/projects/${deps.project}/locations/global/publishers/google/models/${model}:generateContent`;
  const ask = async (body: string): Promise<Response> => {
    const init = { method: 'POST', headers: { authorization: `Bearer ${await accessToken(deps.env, send)}`, 'content-type': 'application/json' }, body };
    const first = await send(us, { ...init, signal: AbortSignal.timeout(US_MS) }).catch(() => null);
    return first?.ok ? first : send(global, init);
  };
  const contents: { role: 'user' | 'model'; parts: Part[] }[] = [
    ...deps.heard().map((line) => ({ role: line.role, parts: [{ text: line.text }] })),
    { role: 'user', parts: [{ text: `(The voice agent asks you) ${need}` }] },
  ];
  const system = `${deps.instructions}\n\nYou are the planner behind this phone call: the voice agent says what you answer. Use the tools as needed, then answer with only the words the agent says next: one or two short spoken sentences.`;
  for (let round = 0; round <= ROUNDS; round++) {
    const body = {
      systemInstruction: { parts: [{ text: system }] },
      contents,
      ...(round < ROUNDS ? { tools: [{ functionDeclarations: deps.tools.map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: t.parameters })) }] } : {}),
      generationConfig: model.startsWith('gemini-3.8') || model.startsWith('gemini-3.6') ? { thinkingConfig: { thinkingLevel: 'LOW' } } : {},
    };
    const answer = await ask(JSON.stringify(body));
    if (!answer.ok) throw new Error(`the planner answered ${answer.status}: ${(await answer.text().catch(() => '')).slice(0, 300)}`);
    const parts = ((await answer.json()) as { candidates?: { content?: { parts?: Part[] } }[] }).candidates?.[0]?.content?.parts ?? [];
    const calls = parts.filter((p) => p.functionCall !== undefined);
    if (calls.length === 0) return parts.map((p) => p.text ?? '').join('').trim() || 'Sorry, could you say that again?';
    contents.push({ role: 'model', parts });
    const results: Part[] = [];
    for (const c of calls) {
      const name = c.functionCall?.name ?? '';
      results.push({ functionResponse: { name, response: await deps.run(name, c.functionCall?.args ?? {}) } });
    }
    contents.push({ role: 'user', parts: results });
  }
  return 'Sorry, could you say that again?';
}

export function plannerTool(deps: PlannerDeps): llm.ToolContextEntry {
  let pending: { need: string; answer: Promise<string>; stalled: boolean } | null = null;
  return llm.tool({
    name: 'ask_planner',
    description: 'Asks the planner what to say next, for times, a booking, a change or anything you are not sure of. Answers the words to say.',
    parameters: { type: 'object', properties: { need: { type: 'string', description: 'What the caller needs, in a short sentence.' } }, required: ['need'] } as { type: 'object' },
    execute: async (input: Record<string, unknown>) => {
      const need = typeof input['need'] === 'string' ? input['need'] : '';
      const started = Date.now();
      if (pending === null || pending.need !== need) pending = { need, answer: plan(deps, need), stalled: false };
      const mine = pending;
      const waited = await Promise.race([mine.answer.then((say) => ({ say })), new Promise<null>((resolve) => setTimeout(() => resolve(null), mine.stalled ? 60_000 : STILL_MS))]).catch((error: unknown) => ({ say: '', error: error instanceof Error ? error.message : String(error) }));
      if (waited === null) {
        mine.stalled = true;
        return { say: 'One moment, still checking.', next: 'Call ask_planner again with the same need.' };
      }
      pending = null;
      deps.timeline({ kind: 'tool', tool: 'ask_planner', ms: Date.now() - started, outcome: 'error' in waited ? 'refused' : 'done', ...('error' in waited ? { error: waited.error.slice(0, 500) } : {}) });
      return 'error' in waited ? { say: 'Sorry, I could not check that just now. A member of the team will call you back.' } : { say: waited.say };
    },
  });
}
