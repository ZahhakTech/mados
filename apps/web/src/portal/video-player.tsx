// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { Notice } from '@mados/ui';
import Hls from 'hls.js';
import { useEffect, useRef } from 'react';
import { useToolQuery } from '../api/api-context.tsx';

export interface Stream {
  videoId: string;
  url: string;
  query: string;
  captions: { language: string; label: string; url: string }[];
  session: string;
}

export type WatchKind = 'play' | 'progress' | 'seek' | 'ended';

export function VideoPlayer({ stream, onWatch, testId }: { stream: Stream | undefined; onWatch?: (kind: WatchKind, positionSeconds: number) => void; testId: string }) {
  const video = useRef<HTMLVideoElement>(null);
  const watch = useRef(onWatch);
  watch.current = onWatch;
  useEffect(() => {
    const element = video.current;
    if (!stream || !element) return;
    const signed = (address: string) => (stream.query ? `${address}${address.includes('?') ? '&' : '?'}${stream.query.replace(/^\?/, '')}` : address);
    let hls: Hls | null = null;
    if (Hls.isSupported()) {
      hls = new Hls({ xhrSetup: (xhr, address) => xhr.open('GET', signed(address), true) });
      hls.loadSource(signed(stream.url));
      hls.attachMedia(element);
    } else element.src = signed(stream.url);
    const send = (kind: WatchKind) => watch.current?.(kind, element.currentTime);
    let last = 0;
    const onPlay = () => send('play');
    const onSeek = () => send('seek');
    const onEnd = () => send('ended');
    const onTime = () => {
      if (element.currentTime - last >= 15) {
        last = element.currentTime;
        send('progress');
      }
    };
    element.addEventListener('play', onPlay);
    element.addEventListener('seeked', onSeek);
    element.addEventListener('ended', onEnd);
    element.addEventListener('timeupdate', onTime);
    return () => {
      element.removeEventListener('play', onPlay);
      element.removeEventListener('seeked', onSeek);
      element.removeEventListener('ended', onEnd);
      element.removeEventListener('timeupdate', onTime);
      hls?.destroy();
    };
  }, [stream]);
  return (
    <video ref={video} controls playsInline className="aspect-video w-full rounded-md bg-surface-subtle" data-testid={testId}>
      {(stream?.captions ?? []).map((c) => (
        <track key={c.language} kind="captions" srcLang={c.language} label={c.label} src={c.url} />
      ))}
    </video>
  );
}

export function VideoPreview({ videoId }: { videoId: string }) {
  const preview = useToolQuery('memberships.videos.preview', { id: videoId });
  if (preview.error) return <Notice tone="danger" title={preview.error.message} />;
  return <VideoPlayer stream={preview.data} testId="video-preview" />;
}
