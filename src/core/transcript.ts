// Picks the transcript source for a video note (spec §4.4):
// platform subtitle > no human voice > too long > local whisper.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { srtToText } from './render.js';
import type { Transcript, VideoInfo } from './types.js';

const run = promisify(execFile);

export interface TranscriptDeps {
  fetchMedia: (url: string) => Promise<Buffer>;
  whisper: (mediaPath: string) => Promise<string>;
  maxMinutes: number;
  whisperModel: string;
}

export async function makeTranscript(video: VideoInfo, deps: TranscriptDeps): Promise<Transcript> {
  // Subtitle URLs carry a signed t= expiry: fetch right after capture, never from stale data.
  const zh = video.subtitles.find(s => s.language === 'zh-CN') ?? video.subtitles.find(s => s.language.startsWith('zh')) ?? video.subtitles.find(s => s.language === 'source');
  if (zh) {
    const srt = (await deps.fetchMedia(zh.url)).toString('utf8');
    return { source: 'platform_subtitle', text: srtToText(srt) };
  }
  if (video.hasHumanVoice === false) return { source: 'no_speech', text: '' };
  if (video.durationSec > deps.maxMinutes * 60) return { source: 'skipped_too_long', text: '' };
  if (!video.url) throw new Error('video has no stream url');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rednote-video-'));
  const file = path.join(dir, 'video.mp4');
  try {
    fs.writeFileSync(file, await deps.fetchMedia(video.url));
    const text = (await deps.whisper(file)).trim();
    if (looksLikeNoSpeech(text, video.durationSec)) return { source: 'no_speech', text: '' };
    return { source: 'whisper', model: deps.whisperModel.split('/').pop(), text };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Whisper hallucinates short repeated phrases on music-only audio. */
export function looksLikeNoSpeech(text: string, durationSec: number): boolean {
  const t = text.replace(/[\s,，。.!！?？]/g, '');
  if (t.length === 0) return true;
  if (durationSec >= 20 && t.length < 6) return true;
  const chunks = text.split(/[，,。.!！?？\n]/).map(s => s.trim()).filter(Boolean);
  return chunks.length >= 4 && new Set(chunks).size <= Math.ceil(chunks.length / 4);
}

export function pythonWhisper(pythonPath: string, scriptPath: string, model: string) {
  return async (mediaPath: string) => {
    // Finder/launchd launches lack Homebrew on PATH; mlx-whisper shells out to ffmpeg.
    const env = { ...process.env, PATH: `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH ?? '/usr/bin:/bin'}` };
    const { stdout } = await run(pythonPath, ['-I', scriptPath, mediaPath, model], { maxBuffer: 32 * 1024 * 1024, timeout: 30 * 60_000, env });
    return (JSON.parse(stdout.trim().split('\n').pop()!) as { text: string }).text;
  };
}
