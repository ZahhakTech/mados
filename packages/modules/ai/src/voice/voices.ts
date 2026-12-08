// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { DEFAULT_PIPELINE_BRAIN, DEFAULT_PIPELINE_HEARING, DEFAULT_VOICE_ENGINE, NEW_AGENTS_START_ON_RECOMMENDED_PARTS, RECOMMENDED_VOICE_PARTS, type Definition, type FieldProblem, type PIPELINE_BRAINS, type PIPELINE_HEARING, type VoiceEngine } from '../agents/definition.ts';

export interface Voice {
  id: string;
  name: string;
  languages: string[];
}

export const VOICE_LANGUAGES: readonly string[] = [
  'ar-EG', 'bn-BD', 'cmn-CN', 'de-DE', 'en-AU', 'en-GB', 'en-IN', 'en-US', 'es-ES', 'es-US', 'fr-CA', 'fr-FR', 'gu-IN', 'hi-IN', 'id-ID', 'it-IT',
  'ja-JP', 'ka-GE', 'kn-IN', 'ko-KR', 'ml-IN', 'mr-IN', 'nl-NL', 'pl-PL', 'pt-BR', 'ro-RO', 'ru-RU', 'ta-IN', 'te-IN', 'th-TH', 'tr-TR', 'uk-UA', 'vi-VN',
];

const LIVE: readonly VoiceEngine[] = ['gemini-3.8-live', 'gemini-planner'];
const ONLY_ON: Readonly<Record<string, readonly VoiceEngine[]>> = { ka: LIVE };
const baseOf = (language: string): string => (language.split('-')[0] ?? '').toLowerCase();

export function enginesFor(languages: readonly string[]): readonly VoiceEngine[] | null {
  const lists = languages.flatMap((l) => { const on = ONLY_ON[baseOf(l)]; return on ? [on] : []; });
  if (new Set(languages.map(baseOf)).size > 1) lists.push(LIVE);
  return lists.length === 0 ? null : lists.reduce((all, on) => all.filter((e) => on.includes(e)));
}

export function languageName(code: string): string {
  const base = code.split('-')[0] ?? code;
  try {
    return new Intl.DisplayNames(['en'], { type: 'language' }).of(base) ?? code;
  } catch {
    return code;
  }
}

export function speaksLine(languages: readonly string[]): string {
  const names = [...new Set(languages.map(languageName))];
  if (names.length <= 1) return '';
  return `You speak ${names.slice(0, -1).join(', ')} and ${names.at(-1) ?? ''}: answer in whichever of them the caller speaks, switch when they do, and never answer in another language.`;
}

const GEMINI_VOICES: readonly [string, string][] = [
  ['Aoede', 'breezy'], ['Achernar', 'soft'], ['Achird', 'friendly'], ['Algenib', 'gravelly'], ['Algieba', 'smooth'], ['Alnilam', 'firm'],
  ['Autonoe', 'bright'], ['Callirrhoe', 'easy-going'], ['Charon', 'informative'], ['Despina', 'smooth'], ['Enceladus', 'breathy'], ['Erinome', 'clear'],
  ['Fenrir', 'excitable'], ['Gacrux', 'mature'], ['Iapetus', 'clear'], ['Kore', 'firm'], ['Laomedeia', 'upbeat'], ['Leda', 'youthful'],
  ['Orus', 'firm'], ['Puck', 'upbeat'], ['Pulcherrima', 'forward'], ['Rasalgethi', 'informative'], ['Sadachbia', 'lively'], ['Sadaltager', 'knowledgeable'],
  ['Schedar', 'even'], ['Sulafat', 'warm'], ['Umbriel', 'easy-going'], ['Vindemiatrix', 'gentle'], ['Zephyr', 'bright'], ['Zubenelgenubi', 'casual'],
];

export const VOICES: readonly Voice[] = GEMINI_VOICES.map(([id, sound]) => ({ id, name: `${id} (${sound})`, languages: [...VOICE_LANGUAGES] }));

export function geminiVoice(voiceId: string): string {
  const name = voiceId.split('-').at(-1) ?? '';
  return GEMINI_VOICES.some(([id]) => id === name) ? name : (GEMINI_VOICES[0]?.[0] ?? 'Aoede');
}

export function speaks(voice: Voice, language: string): boolean {
  const want = language.toLowerCase();
  return voice.languages.some((l) => {
    const have = l.toLowerCase();
    return have === want || have.startsWith(`${want}-`) || want.startsWith(`${have}-`);
  });
}

export function voicesFor(languages: readonly string[]): Voice[] {
  return VOICES.filter((v) => languages.every((l) => speaks(v, l)));
}

export type VoiceSettings = NonNullable<Definition['voice']>;

export function spokenLanguages(voice: Pick<VoiceSettings, 'languages' | 'otherLanguages'>): string[] {
  const first = voice.languages[0];
  if (first === undefined) return [];
  const spoken = [first];
  for (const l of voice.otherLanguages ?? []) if (!spoken.some((s) => baseOf(s) === baseOf(l))) spoken.push(l);
  return spoken;
}

export const DEFAULT_MAX_MINUTES = 15;
export const DEFAULT_LANGUAGES = ['en-US'];

export function defaultVoice(languages: readonly string[]): VoiceSettings {
  const voice = voicesFor(languages)[0] ?? VOICES[0];
  const only = enginesFor(languages.slice(0, 1));
  return {
    on: false,
    voiceId: voice?.id ?? '',
    languages: [...languages],
    interruptions: 'allow',
    silence: null,
    recording: false,
    transcripts: false,
    aiNotice: null,
    recordingNotice: null,
    maxMinutes: DEFAULT_MAX_MINUTES,
    ...(only
      ? { engine: only[0] }
      : NEW_AGENTS_START_ON_RECOMMENDED_PARTS
        ? {
            engine: RECOMMENDED_VOICE_PARTS.engine,
            ...(/^en(-|$)/i.test(languages[0] ?? '') ? { hearing: RECOMMENDED_VOICE_PARTS.hearing } : {}),
            brain: RECOMMENDED_VOICE_PARTS.brain,
          }
        : {}),
  };
}

export function voiceParts(voice: VoiceSettings): { engine: VoiceEngine; hearing: (typeof PIPELINE_HEARING)[number]; brain: (typeof PIPELINE_BRAINS)[number] } {
  return { engine: voice.engine ?? DEFAULT_VOICE_ENGINE, hearing: voice.hearing ?? DEFAULT_PIPELINE_HEARING, brain: voice.brain ?? DEFAULT_PIPELINE_BRAIN };
}

export interface VoiceChange {
  on?: boolean | undefined;
  voiceId?: string | undefined;
  languages?: string[] | undefined;
  otherLanguages?: string[] | undefined;
  interruptions?: 'allow' | 'finish-sentence' | undefined;
  silence?: { seconds: number; prompt: string } | null | undefined;
  recording?: boolean | undefined;
  transcripts?: boolean | undefined;
  aiNotice?: string | null | undefined;
  recordingNotice?: string | null | undefined;
  maxMinutes?: number | undefined;
  voicemail?: string | null | undefined;
  engine?: VoiceEngine | null | undefined;
  hearing?: (typeof PIPELINE_HEARING)[number] | null | undefined;
  brain?: (typeof PIPELINE_BRAINS)[number] | null | undefined;
  elevenVoiceId?: string | null | undefined;
  testDirection?: 'inbound' | 'outbound' | undefined;
  callOpening?: string | null | undefined;
  devWorker?: boolean | undefined;
  roomFirst?: boolean | undefined;
}

const listOf = (voices: readonly Voice[]) => voices.map((v) => `${v.name} (${v.id})`).join(', ');

export function changeVoice(before: VoiceSettings | null, change: VoiceChange, problems: FieldProblem[]): VoiceSettings {
  const base = before ?? defaultVoice(change.languages ?? DEFAULT_LANGUAGES);
  const languages = change.languages ?? base.languages;
  if (languages.length === 0) problems.push({ path: 'languages', message: 'Pick at least one language for the agent to answer calls in.' });
  const spoken = spokenLanguages({ languages, otherLanguages: change.otherLanguages ?? base.otherLanguages ?? [] });
  const otherLanguages = spoken.slice(1);
  const checked = [...new Set([...languages, ...(change.otherLanguages ?? base.otherLanguages ?? [])])];
  const can = voicesFor(checked);
  let voiceId = change.voiceId ?? base.voiceId;
  const picked = VOICES.find((v) => v.id === voiceId);
  if (change.voiceId !== undefined) {
    if (!picked) problems.push({ path: 'voiceId', message: `There is no voice ${change.voiceId}. Voices that speak ${checked.join(', ')}: ${listOf(can) || 'none'}.` });
    else if (!checked.every((l) => speaks(picked, l))) {
      problems.push({ path: 'voiceId', message: `${picked.name} cannot speak ${checked.filter((l) => !speaks(picked, l)).join(', ')}. Voices that can: ${listOf(can) || 'none'}.` });
    }
  } else if (!picked || !checked.every((l) => speaks(picked, l))) {
    const next = can[0];
    if (next) voiceId = next.id;
    else if (checked.length > 0) problems.push({ path: 'languages', message: `No voice speaks all of ${checked.join(', ')}. Pick fewer languages.` });
  }
  const aiNotice = change.aiNotice === undefined ? base.aiNotice : change.aiNotice === null || change.aiNotice.trim() === '' ? null : change.aiNotice.trim();
  const recording = change.recording ?? base.recording;
  const transcripts = change.transcripts ?? base.transcripts;
  const callOpening = (change.callOpening === undefined ? base.callOpening : change.callOpening)?.trim();
  const elevenVoiceId = change.elevenVoiceId === undefined ? base.elevenVoiceId : change.elevenVoiceId;
  let engine = change.engine === undefined ? base.engine : (change.engine ?? undefined);
  const only = enginesFor(spoken);
  const runs = engine ?? DEFAULT_VOICE_ENGINE;
  if (only && !only.includes(runs)) {
    const said = spoken.map(languageName).join(', ');
    if (change.engine !== undefined) problems.push({ path: 'engine', message: `Calls in ${said} run only on ${only.join(' or ') || 'no single engine'}. Pick ${only.length === 1 ? 'it' : 'one of them'} as the engine, or change the languages.` });
    else if (change.languages !== undefined || change.otherLanguages !== undefined) {
      if (only[0]) engine = only[0];
      else problems.push({ path: 'otherLanguages', message: `No engine speaks all of ${spoken.map(languageName).join(', ')}. Pick fewer languages.` });
    }
  }
  const hearing = change.hearing === undefined ? base.hearing : (change.hearing ?? undefined);
  const brain = change.brain === undefined ? base.brain : (change.brain ?? undefined);
  return {
    on: change.on ?? base.on,
    voiceId,
    languages,
    ...(otherLanguages.length > 0 ? { otherLanguages } : {}),
    interruptions: change.interruptions ?? base.interruptions,
    silence: change.silence === undefined ? base.silence : change.silence,
    recording,
    transcripts,
    aiNotice,
    recordingNotice: change.recordingNotice === undefined ? base.recordingNotice : change.recordingNotice === null || change.recordingNotice.trim() === '' ? null : change.recordingNotice.trim(),
    maxMinutes: change.maxMinutes ?? base.maxMinutes,
    voicemail: change.voicemail === undefined ? (base.voicemail ?? null) : change.voicemail === null || change.voicemail.trim() === '' ? null : change.voicemail.trim(),
    ...(engine ? { engine } : {}),
    ...(hearing ? { hearing } : {}),
    ...(brain ? { brain } : {}),
    ...(elevenVoiceId ? { elevenVoiceId } : {}),
    ...(change.testDirection ?? base.testDirection ? { testDirection: change.testDirection ?? base.testDirection } : {}),
    ...(callOpening ? { callOpening } : {}),
    ...((change.devWorker ?? base.devWorker) === true ? { devWorker: true } : {}),
    ...((change.roomFirst ?? base.roomFirst) === undefined ? {} : { roomFirst: change.roomFirst ?? base.roomFirst }),
  };
}
