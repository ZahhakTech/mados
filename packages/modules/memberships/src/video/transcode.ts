// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

export interface Rendition {
  name: string;
  height: number;
  width: number;
  bandwidth: number;
}

export interface TranscodeResult {
  durationSeconds: number;
  renditions: Rendition[];
  master: string;
  thumbnail: string | null;
}

interface TranscodeUploads {
  stream(path: string, content: Buffer, contentType: string): Promise<void>;
  audio(content: Buffer, contentType: string): Promise<void>;
}

export interface Transcoder {
  transcode(source: Buffer, limits: TranscodeLimits, uploads: TranscodeUploads): Promise<TranscodeResult>;
}

export interface TranscodeLimits {
  timeoutMs: number;
  memoryBytes: number;
  outputBytes: number;
}

export const DEFAULT_LIMITS: TranscodeLimits = { timeoutMs: 30 * 60_000, memoryBytes: 2 * 1024 ** 3, outputBytes: 20 * 1024 ** 3 };

export class TranscodeFailure extends Error {
  override name = 'TranscodeFailure';
}

const LADDER = [
  { height: 1080, bandwidth: 5_000_000, audio: 128_000 },
  { height: 720, bandwidth: 2_800_000, audio: 128_000 },
  { height: 480, bandwidth: 1_400_000, audio: 96_000 },
  { height: 360, bandwidth: 800_000, audio: 96_000 },
];

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

function run(command: string, args: readonly string[], cwd: string, limits: TranscodeLimits): Promise<Run> {
  const prlimit = existsSync('/usr/bin/prlimit') ? '/usr/bin/prlimit' : null;
  const [bin, argv] = prlimit ? [prlimit, [`--as=${limits.memoryBytes}`, '--', command, ...args]] : [command, [...args]];
  const nice = existsSync('/usr/bin/nice') ? '/usr/bin/nice' : null;
  return new Promise((resolve) => {
    const child = spawn(nice ?? bin, nice ? ['-n', '19', bin, ...argv] : argv, { cwd, env: {}, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.on('data', (chunk: Buffer) => {
      if (stdout.length < 1_000_000) stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-20_000);
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, limits.timeoutMs);
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: `${stderr}\n${error.message}`, timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
  });
}

const TYPES: Readonly<Record<string, string>> = { '.m3u8': 'application/vnd.apple.mpegurl', '.ts': 'video/mp2t', '.m4s': 'video/iso.segment', '.mp4': 'video/mp4', '.jpg': 'image/jpeg', '.vtt': 'text/vtt' };

function onPath(name: string): string {
  if (name.includes('/')) return name;
  for (const dir of (process.env['PATH'] ?? '').split(path.delimiter)) {
    const full = path.join(dir, name);
    if (dir !== '' && existsSync(full)) return full;
  }
  return name;
}

export function ffmpegTranscoder(options: { ffmpeg?: string; ffprobe?: string } = {}): Transcoder {
  const ffmpeg = onPath(options.ffmpeg ?? process.env['MADOS_FFMPEG'] ?? 'ffmpeg');
  const ffprobe = onPath(options.ffprobe ?? process.env['MADOS_FFPROBE'] ?? 'ffprobe');
  return {
    async transcode(source, limits, uploads) {
      const dir = await mkdtemp(path.join(tmpdir(), 'mados-video-'));
      try {
        const input = path.join(dir, 'source');
        await writeFile(input, source);
        const probe = await run(ffprobe, ['-v', 'error', '-protocol_whitelist', 'file', '-print_format', 'json', '-show_format', '-show_streams', 'file:source'], dir, limits);
        if (probe.timedOut) throw new TranscodeFailure('The file took too long to read; it may be damaged.');
        if (probe.code !== 0) throw new TranscodeFailure('This file is not a video we can read. Upload an MP4, MOV or WebM file.');
        const info = JSON.parse(probe.stdout || '{}') as { format?: { duration?: string }; streams?: { codec_type?: string; width?: number; height?: number }[] };
        const video = info.streams?.find((s) => s.codec_type === 'video');
        const audio = info.streams?.some((s) => s.codec_type === 'audio') ?? false;
        const duration = Number(info.format?.duration ?? 0);
        if (!video || !video.height || !video.width || !Number.isFinite(duration) || duration <= 0) throw new TranscodeFailure('This file holds no video picture we can play. Upload an MP4, MOV or WebM file.');
        const rungs = LADDER.filter((r) => r.height <= Math.max(360, video.height ?? 0)).slice(0, 3);
        const split = rungs.map((_, i) => `[v${i}]`).join('');
        const filter = `[0:v]split=${rungs.length}${split};${rungs.map((r, i) => `[v${i}]scale=-2:${r.height}[v${i}o]`).join(';')}`;
        const inputArgs = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-protocol_whitelist', 'file', '-threads', '1'];
        const args = [...inputArgs, '-i', 'file:source', '-filter_complex_threads', '1', '-filter_complex', filter];
        rungs.forEach((r, i) => {
          args.push('-map', `[v${i}o]`, `-c:v:${i}`, 'libx264', `-b:v:${i}`, String(r.bandwidth), '-preset', 'veryfast', '-g', '48', '-sc_threshold', '0');
          if (audio) args.push('-map', '0:a:0', `-c:a:${i}`, 'aac', `-b:a:${i}`, String(r.audio), '-ac', '2');
        });
        args.push(
          '-threads',
          '1',
          '-f',
          'hls',
          '-hls_time',
          '6',
          '-hls_playlist_type',
          'vod',
          '-hls_segment_filename',
          'out/r%v/seg%04d.ts',
          '-master_pl_name',
          'master.m3u8',
          '-var_stream_map',
          rungs.map((_, i) => (audio ? `v:${i},a:${i}` : `v:${i}`)).join(' '),
          'out/r%v/index.m3u8',
        );
        await mkdir(path.join(dir, 'out'), { recursive: true });
        const encode = await run(ffmpeg, args, dir, limits);
        if (encode.timedOut) throw new TranscodeFailure('Processing took longer than its limit; try a shorter or smaller file.');
        if (encode.code !== 0) throw new TranscodeFailure('The video could not be processed: the file may be damaged or in a format we cannot read.');
        const thumb = await run(ffmpeg, [...inputArgs, '-filter_threads', '1', '-ss', String(Math.min(5, duration / 10)), '-i', 'file:source', '-frames:v', '1', '-vf', 'scale=-2:360', '-threads', '1', 'out/thumb.jpg'], dir, limits);
        const sound = audio
          ? await run(ffmpeg, [...inputArgs, '-filter_threads', '1', '-i', 'file:source', '-map', '0:a:0', '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'aac', '-b:a', '32k', '-threads', '1', 'audio.m4a'], dir, limits)
          : null;
        const soundFile = path.join(dir, 'audio.m4a');
        const soundBytes = sound?.code === 0 && existsSync(soundFile) ? (await stat(soundFile)).size : 0;
        const out = path.join(dir, 'out');
        const files: string[] = [];
        let outputBytes = soundBytes;
        for (const entry of await readdir(out, { withFileTypes: true, recursive: true })) {
          if (!entry.isFile()) continue;
          const file = path.join(entry.parentPath, entry.name);
          files.push(file);
          outputBytes += (await stat(file)).size;
        }
        if (outputBytes > limits.outputBytes) throw new TranscodeFailure('The processed video is larger than its limit.');
        if (!files.includes(path.join(out, 'master.m3u8'))) throw new TranscodeFailure('The video could not be processed.');
        for (const file of files) {
          const relative = path.relative(out, file).split(path.sep).join('/');
          await uploads.stream(relative, await readFile(file), TYPES[path.extname(file)] ?? 'application/octet-stream');
        }
        if (soundBytes > 0) await uploads.audio(await readFile(soundFile), 'audio/mp4');
        const aspect = video.width / video.height;
        return {
          durationSeconds: Math.round(duration * 1000) / 1000,
          renditions: rungs.map((r, i) => ({ name: `r${i}`, height: r.height, width: Math.round((r.height * aspect) / 2) * 2, bandwidth: r.bandwidth + (audio ? r.audio : 0) })),
          master: 'master.m3u8',
          thumbnail: thumb.code === 0 && files.includes(path.join(out, 'thumb.jpg')) ? 'thumb.jpg' : null,
        };
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}

export function videoContainer(bytes: Buffer): 'mp4' | 'webm' | null {
  if (bytes.length >= 12 && bytes.subarray(4, 8).toString('latin1') === 'ftyp') return 'mp4';
  if (bytes.length >= 4 && bytes.readUInt32BE(0) === 0x1a45dfa3) return 'webm';
  return null;
}

export function stubTranscoder(): Transcoder {
  return {
    async transcode(source, _limits, uploads) {
      if (videoContainer(source) === null) throw new TranscodeFailure('This file is not a video we can read. Upload an MP4, MOV or WebM file.');
      const rungs: Rendition[] = [
        { name: 'r0', height: 720, width: 1280, bandwidth: 2_928_000 },
        { name: 'r1', height: 480, width: 854, bandwidth: 1_496_000 },
        { name: 'r2', height: 360, width: 640, bandwidth: 896_000 },
      ];
      const duration = Math.max(1, Math.round(source.length / 50_000));
      const master = ['#EXTM3U', '#EXT-X-VERSION:3', ...rungs.flatMap((r) => [`#EXT-X-STREAM-INF:BANDWIDTH=${r.bandwidth},RESOLUTION=${r.width}x${r.height}`, `${r.name}/index.m3u8`]), ''].join('\n');
      await uploads.stream('master.m3u8', Buffer.from(master), TYPES['.m3u8'] ?? '');
      for (const r of rungs) {
        await uploads.stream(
          `${r.name}/index.m3u8`,
          Buffer.from(['#EXTM3U', '#EXT-X-VERSION:3', `#EXT-X-TARGETDURATION:${duration}`, '#EXT-X-PLAYLIST-TYPE:VOD', `#EXTINF:${duration}.0,`, 'seg0000.ts', '#EXT-X-ENDLIST', ''].join('\n')),
          TYPES['.m3u8'] ?? '',
        );
        await uploads.stream(`${r.name}/seg0000.ts`, source, TYPES['.ts'] ?? '');
      }
      await uploads.stream('thumb.jpg', Buffer.from([0xff, 0xd8, 0xff, 0xd9]), 'image/jpeg');
      await uploads.audio(Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypM4A '), Buffer.alloc(16)]), 'audio/mp4');
      return { durationSeconds: duration, renditions: rungs, master: 'master.m3u8', thumbnail: 'thumb.jpg' };
    },
  };
}
