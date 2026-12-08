// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Button, Icon, Input } from '@mados/ui';
import { Room, RoomEvent, Track } from 'livekit-client';
import { Phone, PhoneOff } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useApi, useToolQuery } from '../../api/api-context.tsx';
import { useApp } from '../../app-context.tsx';
import type { MessageKey } from '../../i18n/translator.ts';
import { errorOf } from '../../money/common.tsx';
import type { LiveAgent } from '../types.ts';
import { ReplyText } from './markdown.tsx';
import { ToolCalls } from './versions-log.tsx';

type Direction = 'inbound' | 'outbound';

type Speaking = { who: 'agent' | 'you'; level: number } | null;

type Phase = 'idle' | 'starting' | 'connecting' | 'live' | 'ended' | 'failed' | 'ringing';

function AudioRoom({ url, token, onLive, onFail, onEnd, onSpeaking }: { url: string; token: string; onLive: () => void; onFail: (why: 'microphone' | 'connect', detail: string) => void; onEnd: () => void; onSpeaking: (who: Speaking) => void }) {
  const sounds = useRef<HTMLDivElement>(null);
  const told = useRef({ onLive, onFail, onEnd, onSpeaking });
  told.current = { onLive, onFail, onEnd, onSpeaking };
  useEffect(() => {
    const room = new Room();
    let left = false;
    room.on(RoomEvent.TrackSubscribed, (track) => {
      if (track.kind === Track.Kind.Audio) sounds.current?.append(track.attach());
    });
    room.on(RoomEvent.Disconnected, () => {
      if (!left) told.current.onEnd();
    });
    room.on(RoomEvent.ActiveSpeakersChanged, (speakers) => {
      const loudest = speakers[0];
      told.current.onSpeaking(loudest ? { who: loudest.isLocal ? 'you' : 'agent', level: loudest.audioLevel } : null);
    });
    room.connect(url, token).then(
      () =>
        room.localParticipant.setMicrophoneEnabled(true).then(
          () => !left && told.current.onLive(),
          (caught: unknown) => {
            if (left) return;
            left = true;
            void room.disconnect();
            told.current.onFail('microphone', caught instanceof Error ? caught.message : String(caught));
          },
        ),
      (caught: unknown) => !left && told.current.onFail('connect', caught instanceof Error ? caught.message : String(caught)),
    );
    return () => {
      left = true;
      room.removeAllListeners();
      void room.disconnect();
    };
  }, [url, token]);
  return <div ref={sounds} hidden data-testid="voice-test-room" />;
}

export function Segmented<V extends string>({ label, value, options, onChange, disabled = false, testId }: { label: string; value: V; options: readonly { value: V; label: string }[]; onChange: (next: V) => void; disabled?: boolean; testId: string }) {
  return (
    <div className="flex gap-0.5 rounded-md bg-surface-subtle p-0.5" role="radiogroup" aria-label={label}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={value === o.value}
          disabled={disabled}
          onClick={() => onChange(o.value)}
          className={`h-control-sm flex-1 rounded-sm px-2.5 text-small-medium disabled:opacity-60 ${value === o.value ? 'bg-surface text-text shadow-selected-tab' : 'text-text-secondary hover:text-text'}`}
          data-testid={`${testId}-${o.value}`}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export interface Said {
  from: 'contact' | 'agent' | 'user';
  text: string;
  at?: string | undefined;
}

export function Bubbles({ lines }: { lines: readonly Said[] }) {
  const { format } = useApp();
  return (
    <ol className="flex flex-col gap-3" data-testid="test-bubbles">
      {lines.map((line, i) => {
        const agent = line.from === 'agent';
        return (
          <li key={i} className={`flex flex-col gap-1 ${agent ? 'items-start pe-8' : 'items-end ps-8'}`}>
            <div className={`rounded-lg px-3 py-2 text-message ${agent ? 'rounded-ss-sm bg-surface-subtle text-text' : 'rounded-se-sm bg-primary text-primary-text'}`}>{agent ? <ReplyText text={line.text} /> : line.text}</div>
            {line.at ? <span className="px-1 text-caption text-text-muted">{format.time(new Date(line.at))}</span> : null}
          </li>
        );
      })}
    </ol>
  );
}

function Timer({ from }: { from: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const tick = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(tick);
  }, []);
  return <Duration seconds={Math.max(0, Math.floor((now - from) / 1000))} live />;
}

export function Duration({ seconds, live = false }: { seconds: number; live?: boolean }) {
  return (
    <span className="inline-flex items-center gap-1.5 font-mono text-mono text-text" data-testid="call-duration">
      <span className={`size-1.5 rounded-full ${live ? 'bg-success' : 'bg-text-muted'}`} />
      {`${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`}
    </span>
  );
}

function Level({ speaking }: { speaking: Speaking }) {
  const { t } = useApp();
  const level = speaking?.level ?? 0;
  return (
    <span className="inline-flex items-center gap-2 text-small text-text-secondary" data-testid="voice-test-level">
      <span className="flex h-3.5 items-end gap-0.5" aria-hidden>
        {[0.15, 0.35, 0.6, 0.85].map((at) => (
          <span key={at} className={`w-1 rounded-full transition-all ${level > at ? (speaking?.who === 'agent' ? 'h-3.5 bg-accent' : 'h-3.5 bg-text') : 'h-1 bg-border-strong'}`} />
        ))}
      </span>
      {speaking ? t(speaking.who === 'agent' ? 'ai.agent.test.call.agentSpeaking' : 'ai.agent.test.call.youSpeaking') : t('ai.agent.test.call.quiet')}
    </span>
  );
}

export function VoiceTest({ agent, contact }: { agent: LiveAgent; contact: () => Promise<string> }) {
  const { t } = useApp();
  const api = useApi();
  const [where, setWhere] = useState<'browser' | 'phone'>('browser');
  const [direction, setDirection] = useState<Direction>(agent.voice?.testDirection ?? 'outbound');
  const [phone, setPhone] = useState('');
  const [room, setRoom] = useState<{ url: string; token: string } | null>(null);
  const [entryId, setEntryId] = useState<string | null>(null);
  const [phase, setPhase] = useState<Phase>('idle');
  const [problem, setProblem] = useState<string | null>(null);
  const [liveSince, setLiveSince] = useState<number | null>(null);
  const [details, setDetails] = useState(false);
  const [speaking, setSpeaking] = useState<Speaking>(null);
  const log = useToolQuery('live-ai-agents.log.list', entryId ? { id: agent.id, test: true, limit: 5 } : null);
  const entry = log.data?.entries.find((e) => e.id === entryId) ?? null;
  const { refresh } = log;
  useEffect(() => {
    if (room === null && phase !== 'ringing') return;
    const every = window.setInterval(() => void refresh(), 2_000);
    return () => window.clearInterval(every);
  }, [room, phase, refresh]);
  const answered = phase === 'ringing' && (entry?.transcript.length ?? 0) > 0;
  useEffect(() => {
    if (phase !== 'ringing' || !entry?.endedAt) return;
    if (entry.transcript.length > 0) setPhase('ended');
    else {
      setPhase('failed');
      setProblem(t('ai.agent.test.call.notReached', { reason: entry.summary ?? t('ai.agent.test.call.noAnswer') }));
    }
  }, [phase, entry, t]);

  const start = async () => {
    setProblem(null);
    setDetails(false);
    setPhase('starting');
    try {
      if (where === 'phone') {
        const { data: { contact: mine } } = await api.change('contacts.upsert', { phone: phone.trim() });
        const { data } = await api.change('live-ai-agents.test', { id: agent.id, contactId: mine.id, mode: 'voice', direction, onPhone: true });
        setEntryId(data.logEntryId);
        setPhase('ringing');
      } else {
        const { data } = await api.change('live-ai-agents.test', { id: agent.id, contactId: await contact(), mode: 'voice', direction });
        setEntryId(data.logEntryId);
        if (data.room?.url) {
          setPhase('connecting');
          setRoom({ url: data.room.url, token: data.room.token });
        } else {
          setPhase('failed');
          setProblem(t('ai.agent.test.call.noRooms'));
        }
      }
    } catch (caught) {
      setPhase('failed');
      setProblem(t('ai.agent.test.call.couldNot', { reason: errorOf(caught).message }));
    }
  };

  const end = useCallback(() => {
    setRoom(null);
    setPhase((was) => (was === 'live' ? 'ended' : was === 'connecting' ? 'failed' : was));
    setProblem((was) => was ?? t('ai.agent.test.call.closedEarly'));
    void refresh();
  }, [refresh, t]);
  const hangUp = useCallback(() => {
    setRoom(null);
    setPhase('ended');
    setProblem(null);
    void refresh();
  }, [refresh]);
  const live = useCallback(() => {
    setPhase('live');
    setLiveSince(Date.now());
  }, []);
  const fail = useCallback(
    (why: 'microphone' | 'connect', detail: string) => {
      setRoom(null);
      setPhase('failed');
      setProblem(why === 'microphone' ? t('ai.agent.test.call.microphone') : t('ai.agent.test.call.couldNot', { reason: detail }));
    },
    [t],
  );

  const lines = entry?.transcript ?? [];
  const inCall = room !== null;
  const status = phase === 'failed' ? (problem ?? t('ai.agent.test.call.failed')) : answered ? t('ai.agent.test.call.phase.live') : t(`ai.agent.test.call.phase.${phase}` as MessageKey);
  const disabled = phase === 'starting' || phase === 'ringing' || (where === 'phone' && phone.trim() === '');

  if (inCall || lines.length > 0 || phase === 'ringing') {
    return (
      <div className="flex min-h-0 flex-1 flex-col" data-testid="voice-test">
        <div className="flex min-h-7 items-center gap-2 pb-3">
          {phase === 'live' && inCall ? (
            <Level speaking={speaking} />
          ) : (
            <span className={`text-small ${phase === 'failed' ? 'text-danger' : 'text-text-secondary'}`} data-testid="voice-test-status">
              {status}
            </span>
          )}
          {liveSince !== null && inCall ? (
            <span className="ms-auto">
              <Timer from={liveSince} />
            </span>
          ) : null}
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto" data-testid="voice-test-transcript">
          {lines.length ? <Bubbles lines={lines} /> : <p className="py-10 text-center text-body text-text-muted">{t('ai.agent.test.call.listening')}</p>}
          {details && entry ? (
            <div className="mt-4 flex flex-col gap-2 border-t border-border pt-3 text-small text-text-secondary" data-testid="voice-test-details">
              {(entry.timeline ?? []).map((line, i) => (
                <span key={i}>
                  {line.kind === 'turn'
                    ? t('ai.agent.log.timeline.turn', { ms: String(line.latencyMs ?? 0) })
                    : line.kind === 'tool'
                      ? t('ai.agent.log.timeline.tool', { tool: line.tool ?? '', ms: String(line.ms ?? 0), outcome: line.outcome ?? '' })
                      : t('ai.agent.log.timeline.error', { error: line.error ?? '' })}
                </span>
              ))}
              <ToolCalls calls={entry.toolCalls} />
            </div>
          ) : null}
        </div>
        <div className="flex items-center gap-2 pt-3">
          {entry ? (
            <Button size="sm" variant="ghost" onClick={() => setDetails(!details)} aria-expanded={details} data-testid="voice-test-details-toggle">
              {t(details ? 'ai.agent.test.call.hideDetails' : 'ai.agent.test.call.details')}
            </Button>
          ) : null}
          {inCall ? (
            <Button variant="danger" className="ms-auto" onClick={hangUp} data-testid="voice-test-hang-up">
              <Icon icon={PhoneOff} size="sm" />
              {t('ai.agent.test.call.end')}
            </Button>
          ) : (
            <Button variant="primary" className="ms-auto" onClick={() => void start()} disabled={disabled} data-testid="voice-test-start">
              <Icon icon={Phone} size="sm" />
              {t('ai.agent.test.call.again')}
            </Button>
          )}
        </div>
        {room ? <AudioRoom url={room.url} token={room.token} onLive={live} onFail={fail} onEnd={end} onSpeaking={setSpeaking} /> : null}
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2" data-testid="voice-test">
      <Segmented
        label={t('ai.agent.test.call.where')}
        value={where}
        onChange={setWhere}
        testId="voice-test"
        options={[
          { value: 'browser', label: t('ai.agent.test.call.browser') },
          { value: 'phone', label: t('ai.agent.test.call.phone') },
        ]}
      />
      <Segmented
        label={t('ai.agent.test.call.direction')}
        value={direction}
        onChange={setDirection}
        testId="voice-test-direction"
        options={[
          { value: 'inbound', label: t('ai.agent.test.call.inbound') },
          { value: 'outbound', label: t('ai.agent.test.call.outbound') },
        ]}
      />
      {where === 'phone' ? <Input aria-label={t('ai.agent.callMe.phone')} type="tel" inputMode="tel" autoComplete="tel" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder={t('ai.agent.test.call.phonePlaceholder')} data-testid="voice-test-number" /> : null}
      <div className="flex flex-1 flex-col items-center justify-center gap-4 py-8">
        <button
          type="button"
          className="flex size-22 items-center justify-center rounded-full bg-accent text-accent-text transition-transform hover:scale-105 disabled:opacity-50 disabled:hover:scale-100"
          onClick={() => void start()}
          disabled={disabled}
          aria-label={where === 'phone' ? t('ai.agent.callMe.call') : t('ai.agent.test.call.start')}
          data-testid="voice-test-start"
        >
          <Icon icon={Phone} className="size-8" />
        </button>
        <p className={`max-w-64 text-center text-small ${phase === 'failed' ? 'text-danger' : 'text-text-secondary'}`} data-testid="voice-test-status">
          {status}
        </p>
      </div>
    </div>
  );
}
