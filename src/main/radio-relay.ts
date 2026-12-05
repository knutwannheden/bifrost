import fs from 'node:fs';
import os from 'node:os';

export interface Station {
  name: string;
  url: string;
}

/** Reads the stations of a channels file in dhr's format, a JSON list of names and stream URLs. */
export function loadStations(file: string): { stations: Station[] } | { error: string } {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file.replace(/^~(?=\/|$)/, os.homedir()), 'utf-8'));
    if (!Array.isArray(parsed)) return { error: 'the channels file is not a list' };
    const stations = parsed.filter(
      (s): s is Station => typeof s?.name === 'string' && typeof s?.url === 'string' && s.url.length > 0,
    );
    return stations.length > 0 ? { stations } : { error: 'the channels file lists no stations' };
  } catch (err) {
    return { error: (err as Error).message };
  }
}

/** Takes the ICY title blocks out of a stream that carries one after every `interval` bytes of audio. */
export class IcyDemuxer {
  private readonly interval: number;
  private readonly onTitle: (title: string) => void;
  private audioLeft: number;
  private block: Uint8Array | null = null;
  private filled = 0;
  private lastTitle: string | null = null;

  constructor(interval: number, onTitle: (title: string) => void) {
    this.interval = interval;
    this.onTitle = onTitle;
    this.audioLeft = interval;
  }

  push(chunk: Uint8Array): Uint8Array {
    const audio: Uint8Array[] = [];
    let at = 0;
    while (at < chunk.length) {
      if (this.block) {
        const n = Math.min(this.block.length - this.filled, chunk.length - at);
        this.block.set(chunk.subarray(at, at + n), this.filled);
        this.filled += n;
        at += n;
        if (this.filled === this.block.length) {
          this.report(this.block);
          this.block = null;
          this.audioLeft = this.interval;
        }
      } else if (this.audioLeft === 0) {
        const size = chunk[at++] * 16;
        if (size === 0) this.audioLeft = this.interval;
        else {
          this.block = new Uint8Array(size);
          this.filled = 0;
        }
      } else {
        const n = Math.min(this.audioLeft, chunk.length - at);
        audio.push(chunk.subarray(at, at + n));
        at += n;
        this.audioLeft -= n;
      }
    }
    return audio.length === 1 ? audio[0] : Buffer.concat(audio);
  }

  private report(block: Uint8Array): void {
    const match = /StreamTitle='(.*?)';/s.exec(decode(block));
    if (!match) return;
    const title = match[1].trim();
    if (title === this.lastTitle) return;
    this.lastTitle = title;
    this.onTitle(title);
  }
}

/** Stations send titles in UTF-8 or, older ones, in Latin-1. */
function decode(block: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(block);
  } catch {
    return new TextDecoder('latin1').decode(block);
  }
}

let playing: AbortController | null = null;

/**
 * Answers the audio of a station from the channels file, with its titles
 * reported rather than left in the stream. One station plays at a time, so
 * tuning another ends the last one's download.
 */
export async function relayStation(
  channelsFile: string,
  index: number,
  onTitle: (title: string) => void,
): Promise<Response> {
  const loaded = loadStations(channelsFile);
  if ('error' in loaded) return new Response(loaded.error, { status: 404 });
  const station = loaded.stations[index];
  if (!station) return new Response(`No station ${index + 1} in the channels file`, { status: 404 });

  playing?.abort();
  const download = new AbortController();
  playing = download;
  let upstream: Response;
  try {
    upstream = await fetch(station.url, {
      // Some stations refuse a client that does not name itself.
      headers: { 'Icy-MetaData': '1', 'User-Agent': 'Bifrost' },
      signal: download.signal,
    });
  } catch (err) {
    return new Response(`${station.name}: ${(err as Error).message}`, { status: 502 });
  }
  if (!upstream.ok || !upstream.body) {
    download.abort();
    return new Response(`${station.name} answered ${upstream.status}`, { status: 502 });
  }

  const interval = Number(upstream.headers.get('icy-metaint'));
  const demuxer = interval > 0 ? new IcyDemuxer(interval, onTitle) : null;
  const reader = upstream.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(demuxer ? demuxer.push(value) : value);
      } catch (err) {
        controller.error(err);
      }
    },
    cancel() {
      download.abort();
    },
  });
  return new Response(body, {
    headers: {
      'Content-Type': upstream.headers.get('content-type') ?? 'audio/mpeg',
      // The window measures the meter from the audio, which a media element allows only for a stream open to it.
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store',
    },
  });
}
