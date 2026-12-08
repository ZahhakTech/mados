// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import * as z from 'zod';
import { DEFAULT_PIPELINE_BRAIN, DEFAULT_PIPELINE_HEARING, DEFAULT_VOICE_ENGINE, NEW_AGENTS_START_ON_RECOMMENDED_PARTS, PIPELINE_BRAINS, PIPELINE_HEARING, RECOMMENDED_VOICE_PARTS, VOICE_ENGINES, type VoiceEngine } from '../agents/definition.ts';
import { VOICE_LANGUAGES, VOICES } from './voices.ts';

export const CatalogueSet = z.object({
  engine: z.enum(VOICE_ENGINES).optional(),
  hearing: z.enum(PIPELINE_HEARING).optional(),
  brain: z.enum(PIPELINE_BRAINS).optional(),
  voiceId: z.string().optional(),
  elevenVoiceId: z.string().optional(),
});
const Leaf = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  available: z.boolean(),
  reason: z.string().nullable(),
  set: CatalogueSet,
  recommended: z.boolean().optional(),
  fallsBack: z.boolean().optional(),
  languages: z.array(z.string()).optional(),
  sample: z.boolean().optional(),
});
const LeafPicker = z.object({ id: z.string(), name: z.string(), options: z.array(Leaf), note: z.string().nullable() });
const Option = Leaf.extend({ pickers: z.array(LeafPicker).optional() });
const Picker = z.object({ id: z.string(), name: z.string(), options: z.array(Option), note: z.string().nullable() });
export const CatalogueMode = Option.extend({
  tag: z.string().nullable(),
  engines: z.array(z.enum(VOICE_ENGINES)),
  price: z.object({ amountMicros: z.number(), currency: z.string() }).nullable(),
  pickers: z.array(Picker),
});
export const Catalogue = z.object({
  modes: z.array(CatalogueMode),
  defaults: z.object({ engine: z.enum(VOICE_ENGINES), hearing: z.enum(PIPELINE_HEARING), brain: z.enum(PIPELINE_BRAINS), elevenVoiceId: z.string().nullable() }),
});
export type Catalogue = z.output<typeof Catalogue>;
type LeafOption = z.output<typeof Leaf>;

export interface ElevenVoices {
  voices: readonly { id: string; name: string; labels: Readonly<Record<string, string>> }[];
  default: string | null;
}

const ENGINES: Record<VoiceEngine, { name: string; description: string }> = {
  pipeline: { name: 'Standard', description: 'Listens, thinks and speaks with three separate parts.' },
  'pipeline-fish': { name: 'Standard, with a Fish Audio voice', description: 'Listens, thinks and speaks with three separate parts; Fish Audio speaks.' },
  'pipeline-gemini-tts': { name: 'Standard, with a Gemini voice', description: 'Listens, thinks and speaks with three separate parts; Gemini 3.8 Flash-Lite TTS speaks.' },
  'pipeline-elevenlabs-v4-turbo': { name: 'Standard, with an ElevenLabs v4 Turbo voice', description: 'Listens, thinks and speaks with three separate parts; ElevenLabs v4 Turbo speaks.' },
  'pipeline-elevenlabs-v4': { name: 'Standard, with an ElevenLabs v4 voice', description: 'Listens, thinks and speaks with three separate parts; ElevenLabs v4 speaks.' },
  'gemini-3.8-live': { name: 'Gemini 3.8 Live', description: "Google's realtime voice model." },
  'gemini-3.8-live-extended-thinking': { name: 'Gemini 3.8 Live, extended thinking', description: 'Thinks longer before it answers, and goes on talking while its tools run.' },
  'gemini-3.1-flash-live': { name: 'Gemini 3.1 Flash Live', description: "Google's earlier fast realtime model." },
  'gemini-2.5-flash-native-audio': { name: 'Gemini 2.5 Flash native audio', description: "Google's earlier realtime model." },
  phonic: { name: 'Phonic', description: "Phonic's realtime voice model." },
  'fish-live': { name: 'Fish Live', description: "Fish Audio's realtime voice agent." },
  'gpt-live': { name: 'GPT Live', description: "OpenAI's realtime model, through LiveKit." },
  'gemini-planner': { name: 'Talker and planner', description: 'A realtime model talks while a thinking model decides and books.' },
};
const HEARING: Record<(typeof PIPELINE_HEARING)[number], { name: string; description: string }> = {
  'deepgram-flux': { name: 'Deepgram Flux', description: 'Hears the caller and when they have finished, so replies come sooner.' },
  'chirp-3': { name: 'Chirp 3', description: "Google's streaming speech recognition." },
  'gemini-transcribe': { name: 'Gemini 3.5 Transcribe Live', description: "Google's Gemini transcription." },
};
const BRAINS: Record<(typeof PIPELINE_BRAINS)[number], { name: string; description: string }> = {
  'gemini-3.6-flash': { name: 'Gemini 3.6 Flash', description: 'Quick to answer, and capable.' },
  'gemini-3.8-flash': { name: 'Gemini 3.8 Flash', description: 'Fast and capable.' },
  'gemini-4-hydrogen': { name: 'Gemini 4 Hydrogen', description: 'The most capable; slower to answer.' },
  'gemini-3.5-flash-lite': { name: 'Gemini 3.5 Flash-Lite', description: 'The fastest.' },
};
const ELEVENLABS: { engine: VoiceEngine; id: string; name: string; description: string }[] = [
  { engine: 'pipeline-elevenlabs-v4-turbo', id: 'elevenlabs-v4-turbo', name: 'ElevenLabs v4 Turbo', description: "ElevenLabs' fast voices, made for live calls." },
  { engine: 'pipeline-elevenlabs-v4', id: 'elevenlabs-v4', name: 'ElevenLabs v4', description: "ElevenLabs' richest voices; a little slower to start." },
];
const FLUX_LANGUAGES = ['en', ...VOICE_LANGUAGES.filter((l) => l.startsWith('en-'))];
const REALTIME: VoiceEngine[] = ['gemini-3.8-live', 'gemini-3.8-live-extended-thinking', 'gemini-3.1-flash-live', 'gemini-2.5-flash-native-audio', 'phonic', 'fish-live', 'gpt-live'];
const OWN_VOICE: ReadonlySet<VoiceEngine> = new Set(['phonic', 'fish-live', 'gpt-live']);

function soundOf(labels: Readonly<Record<string, string>>): string | null {
  const words = ['accent', 'gender', 'age', 'use_case', 'use case'].map((k) => labels[k]?.trim() ?? '').filter((w) => w !== '');
  const text = [...new Set(words)].join(', ');
  return text === '' ? null : `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
}

export function catalogue(off: readonly { engine: string; reason: string }[], price: { amountMicros: number; currency: string } | null, eleven: ElevenVoices = { voices: [], default: null }): Catalogue {
  const why = (id: string) => off.find((o) => o.engine === id)?.reason ?? null;
  const leaf = (id: string, name: string, description: string | null, set: LeafOption['set'], runs?: string): LeafOption => ({ id, name, description, available: runs === undefined || why(runs) === null, reason: runs === undefined ? null : why(runs), set });
  const recommended = (option: LeafOption, yes: boolean): LeafOption => (yes ? { ...option, recommended: true } : option);
  const voices = (engine?: VoiceEngine): LeafOption[] => VOICES.map((v) => ({ ...leaf(v.id, v.name, null, engine === undefined ? { voiceId: v.id } : { engine, voiceId: v.id }), languages: [...v.languages], sample: true }));
  const elevenVoices: LeafOption[] = eleven.voices.map((v) => ({ ...leaf(v.id, v.name, soundOf(v.labels), { elevenVoiceId: v.id }), sample: false }));
  const voicePicker = (engine: VoiceEngine) =>
    OWN_VOICE.has(engine) ? { id: 'voice', name: 'Voice', options: [], note: `Voice set by ${ENGINES[engine].name}` } : { id: 'voice', name: 'Voice', options: voices(), note: null };
  const mode = (id: string, engines: VoiceEngine[], tag: string | null, pickers: z.output<typeof Picker>[], set?: LeafOption['set']): z.output<typeof CatalogueMode> => {
    const first = engines[0] ?? DEFAULT_VOICE_ENGINE;
    const name = id === 'realtime' ? 'Realtime' : ENGINES[first].name;
    const description = id === 'realtime' ? 'One model hears, thinks and speaks.' : ENGINES[first].description;
    return { ...leaf(id, name, description, set ?? { engine: first }), available: engines.some((e) => why(e) === null), reason: null, tag, engines, price, pickers };
  };
  return {
    modes: [
      mode('standard', [DEFAULT_VOICE_ENGINE, 'pipeline-gemini-tts', 'pipeline-fish', ...ELEVENLABS.map((e) => e.engine)], null, [
        {
          id: 'listening',
          name: 'Listening',
          options: (['deepgram-flux', 'chirp-3', 'gemini-transcribe'] as const).map((h) => ({
            ...recommended(leaf(h, HEARING[h].name, HEARING[h].description, { hearing: h }, h), h === RECOMMENDED_VOICE_PARTS.hearing),
            ...(h === 'deepgram-flux' ? { languages: FLUX_LANGUAGES, fallsBack: true } : {}),
          })),
          note: null,
        },
        {
          id: 'thinking',
          name: 'Thinking',
          options: (['gemini-3.6-flash', 'gemini-3.8-flash', 'gemini-4-hydrogen', 'gemini-3.5-flash-lite'] as const).map((b) => recommended(leaf(b, BRAINS[b].name, BRAINS[b].description, { brain: b }), b === RECOMMENDED_VOICE_PARTS.brain)),
          note: null,
        },
        {
          id: 'voice-model',
          name: 'Voice model',
          options: [
            ...ELEVENLABS.map((e) => ({
              ...recommended(leaf(e.id, e.name, e.description, { engine: e.engine }, e.engine), e.engine === RECOMMENDED_VOICE_PARTS.engine),
              fallsBack: true,
              pickers: [{ id: 'voice', name: 'Voice', options: elevenVoices, note: elevenVoices.length ? null : 'Voice list unavailable' }],
            })),
            { ...leaf('chirp-3-hd', 'Chirp 3 HD', "Google's streaming voices.", { engine: 'pipeline' }), pickers: [{ id: 'voice', name: 'Voice', options: voices('pipeline'), note: null }] },
            {
              ...leaf('gemini-tts', 'Gemini 3.8 Flash-Lite TTS', "Google's newest voice model, made for live calls.", { engine: 'pipeline-gemini-tts' }, 'pipeline-gemini-tts'),
              pickers: [{ id: 'voice', name: 'Voice', options: voices('pipeline-gemini-tts').map((v) => ({ ...v, sample: false })), note: null }],
            },
            { ...leaf('fish', 'Fish Audio', "A voice from Fish Audio's library.", { engine: 'pipeline-fish' }, 'pipeline-fish'), pickers: [{ id: 'voice', name: 'Voice', options: [], note: 'Voice set by Fish Audio' }] },
          ],
          note: null,
        },
      ], { engine: NEW_AGENTS_START_ON_RECOMMENDED_PARTS && why(RECOMMENDED_VOICE_PARTS.engine) === null ? RECOMMENDED_VOICE_PARTS.engine : DEFAULT_VOICE_ENGINE }),
      mode('realtime', REALTIME, 'Realtime', [
        { id: 'model', name: 'Model', options: REALTIME.map((e) => ({ ...leaf(e, ENGINES[e].name, ENGINES[e].description, { engine: e }, e), pickers: [voicePicker(e)] })), note: null },
      ]),
      mode('talker-planner', ['gemini-planner'], 'Realtime', [
        { id: 'talks', name: 'Talks', options: [], note: 'Gemini 3.8 Live' },
        { id: 'decides', name: 'Decides and books', options: [], note: 'Gemini 3.6 Flash' },
        voicePicker('gemini-planner'),
      ]),
    ],
    defaults: { engine: DEFAULT_VOICE_ENGINE, hearing: DEFAULT_PIPELINE_HEARING, brain: DEFAULT_PIPELINE_BRAIN, elevenVoiceId: eleven.default },
  };
}
