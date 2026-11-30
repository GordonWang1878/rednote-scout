export type NoteType = 'normal' | 'video';

export interface Metrics {
  likes: number;
  collects: number;
  comments: number;
  shares: number;
}

/** A note as seen in a list (search results, creator page). Metrics may be partial. */
export interface ListItem {
  noteId: string;
  xsecToken: string;
  type: NoteType;
  title: string;
  authorId: string;
  author: string;
  metrics: Partial<Metrics>;
  publishedAt?: number;
}

export interface Subtitle {
  language: string;
  url: string;
}

export interface VideoInfo {
  url: string;
  durationSec: number;
  hasHumanVoice: boolean | null;
  subtitles: Subtitle[];
}

export interface Note {
  noteId: string;
  xsecToken: string;
  type: NoteType;
  title: string;
  desc: string;
  authorId: string;
  author: string;
  authorXsecToken: string;
  publishedAt: number;
  updatedAt: number;
  ipLocation: string | null;
  tags: string[];
  metrics: Metrics;
  images: string[];
  video: VideoInfo | null;
}

export interface Comment {
  id: string;
  user: string;
  content: string;
  likes: number;
  createdAt: number;
  ipLocation: string | null;
  subCommentCount: number;
}

export type TranscriptSource = 'platform_subtitle' | 'whisper' | 'no_speech' | 'skipped_too_long';

export interface Transcript {
  source: TranscriptSource;
  model?: string;
  text: string;
}
