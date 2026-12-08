// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

const VOICES_URL = 'https://api.elevenlabs.io/v1/voices';
const KEEP_MS = 600_000;
const RETRY_MS = 60_000;

const PLUGIN_DEFAULT_VOICE = 'bIHbv24MWmeRgasZH58o';
export const elevenDefaultVoice = (env: NodeJS.ProcessEnv): string => env['ELEVEN_VOICE_ID'] || PLUGIN_DEFAULT_VOICE;

export interface ElevenVoice {
  id: string;
  name: string;
  labels: Record<string, string>;
}

let kept: { at: number; voices: ElevenVoice[]; good: boolean } | null = null;

export async function elevenVoices(env: NodeJS.ProcessEnv, fetcher: typeof fetch = fetch): Promise<{ voices: ElevenVoice[]; default: string | null }> {
  const key = env['ELEVEN_API_KEY'];
  if (!key) return { voices: [], default: null };
  const fresh = kept !== null && Date.now() - kept.at < (kept.good ? KEEP_MS : RETRY_MS);
  if (!fresh) {
    try {
      const answer = await fetcher(VOICES_URL, { headers: { 'xi-api-key': key }, signal: AbortSignal.timeout(5_000) });
      if (!answer.ok) throw new Error(`ElevenLabs answered ${answer.status}`);
      const body = (await answer.json()) as { voices?: { voice_id?: unknown; name?: unknown; labels?: unknown }[] };
      const voices = (body.voices ?? []).flatMap((v) =>
        typeof v.voice_id === 'string' && typeof v.name === 'string'
          ? [{ id: v.voice_id, name: v.name, labels: Object.fromEntries(Object.entries(v.labels !== null && typeof v.labels === 'object' ? v.labels : {}).filter((e): e is [string, string] => typeof e[1] === 'string')) }]
          : [],
      );
      kept = { at: Date.now(), voices, good: true };
    } catch {
      kept = { at: Date.now(), voices: kept?.voices ?? [], good: false };
    }
  }
  return { voices: kept?.voices ?? [], default: elevenDefaultVoice(env) };
}

export async function elevenVoiceState(id: string, env: NodeJS.ProcessEnv, fetcher: typeof fetch = fetch): Promise<'held' | 'missing' | 'refused' | 'unknown'> {
  const key = env['ELEVEN_API_KEY'];
  if (!key) return 'unknown';
  try {
    const kept = await fetcher(`http://127.0.0.1:${env['PORT'] ?? 8080}/voices/elevenlabs`, { signal: AbortSignal.timeout(800) });
    const body = kept.ok ? ((await kept.json()) as { voices?: { id?: unknown }[] }) : null;
    if (body?.voices?.some((v) => v.id === id)) return 'held';
  } catch {
  }
  try {
    const answer = await fetcher(`${VOICES_URL}/${encodeURIComponent(id)}`, { headers: { 'xi-api-key': key }, signal: AbortSignal.timeout(1_500) });
    if (answer.ok) return 'held';
    if (answer.status === 401) return 'refused';
    return answer.status === 400 || answer.status === 404 || answer.status === 422 ? 'missing' : 'unknown';
  } catch {
    return 'unknown';
  }
}
