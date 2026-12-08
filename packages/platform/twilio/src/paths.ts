// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

export const TEXTS_PATH = '/twilio/messages';
export const TEXT_STATUS_PATH = '/twilio/messages/status';
export const MEDIA_PATH = '/twilio/media';
export const VOICE_PATH = '/twilio/voice';
export const VOICE_STATUS_PATH = '/twilio/voice/status';
export const RECORDING_PATH = '/twilio/voice/recording';
export const TRANSCRIPTION_PATH = '/twilio/voice/transcription';
export const REVIEWS_PATH = '/twilio/reviews';

export const ASKED_AGAIN = '#rc=3&rp=ct,5xx,rt';

export function numberHooks(hookBase: string): Record<string, string> {
  const base = hookBase.replace(/\/+$/, '');
  return {
    SmsUrl: `${base}${TEXTS_PATH}${ASKED_AGAIN}`,
    SmsMethod: 'POST',
    VoiceUrl: `${base}${VOICE_PATH}${ASKED_AGAIN}`,
    VoiceMethod: 'POST',
    StatusCallback: `${base}${VOICE_STATUS_PATH}${ASKED_AGAIN}`,
    StatusCallbackMethod: 'POST',
  };
}
