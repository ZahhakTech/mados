// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

const FISH_CREDIT_URL = 'https://api.fish.audio/wallet/self/api-credit';
let fishChecked: { at: number; reason: string | null } | null = null;

async function fishReason(key: string | undefined, fetcher: typeof fetch): Promise<string | null> {
  if (!key) return 'This server has no Fish Audio key.';
  if (fishChecked && Date.now() - fishChecked.at < 600_000) return fishChecked.reason;
  let reason: string | null = null;
  try {
    const answer = await fetcher(FISH_CREDIT_URL, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(5_000) });
    const body = (await answer.json().catch(() => null)) as { credit?: unknown } | null;
    const credit = Number(body?.credit ?? NaN);
    if (!answer.ok) reason = `Fish Audio refused this server's key (${answer.status}).`;
    else if (Number.isFinite(credit) && credit <= 0) reason = 'The Fish Audio account has no credit left.';
  } catch {
    reason = null;
  }
  fishChecked = { at: Date.now(), reason };
  return reason;
}

export async function enginesOff(env: NodeJS.ProcessEnv, fetcher: typeof fetch = fetch): Promise<{ engine: string; reason: string }[]> {
  const off: { engine: string; reason: string }[] = [];
  if (!env['GEMINI_API_KEY']) for (const engine of ['gemini-3.8-live-extended-thinking', 'gemini-3.1-flash-live']) off.push({ engine, reason: 'Served only on the Gemini API, and this server has no Gemini API key.' });
  if (env['GEMINI_TTS_VERTEX'] === '0' && !env['GEMINI_API_KEY']) off.push({ engine: 'pipeline-gemini-tts', reason: 'Gemini TTS is set to the Gemini API here, and this server has no Gemini API key.' });
  if (!env['PHONIC_API_KEY']) off.push({ engine: 'phonic', reason: 'This server has no Phonic key.' });
  if (!env['DEEPGRAM_API_KEY']) off.push({ engine: 'deepgram-flux', reason: 'This server has no Deepgram key.' });
  if (!env['ELEVEN_API_KEY']) for (const engine of ['pipeline-elevenlabs-v4-turbo', 'pipeline-elevenlabs-v4']) off.push({ engine, reason: 'This server has no ElevenLabs key.' });
  if (!/\.livekit\.cloud$/.test(new URL(env['LIVEKIT_URL'] || 'wss://x.livekit.cloud').hostname)) off.push({ engine: 'gpt-live', reason: "Needs LiveKit Cloud's inference, which our own LiveKit server doesn't have." });
  const fish = await fishReason(env['FISH_API_KEY'], fetcher);
  if (fish) for (const engine of ['pipeline-fish', 'fish-live']) off.push({ engine, reason: fish });
  return off;
}
