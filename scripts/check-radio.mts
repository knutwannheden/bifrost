/**
 * The radio relay hands the window a station's audio with its ICY title blocks
 * taken out, and reports each new title. A local server stands in for the
 * station. The window draws the meter from the audio in dhr's eight bars.
 * Run with `npm run check:radio`.
 */
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { IcyDemuxer, relayStation } from '../src/main/radio-relay.ts';
import { levelBars } from '../src/renderer/utils/level-bars.ts';

let failed = 0;
function check(name: string, ok: boolean, detail = '') {
  if (!ok) failed++;
  console.log(`${ok ? 'ok' : 'FAIL'} — ${name}${ok || !detail ? '' : `\n  ${detail}`}`);
}

const INTERVAL = 8;

const SAMPLE_RATE = 48_000;
const bins = new Float32Array(1024).fill(Number.NEGATIVE_INFINITY);
check(
  'silence draws empty bars',
  levelBars(bins, SAMPLE_RATE) === ' '.repeat(8),
  JSON.stringify(levelBars(bins, SAMPLE_RATE)),
);
// 60 Hz falls in bin 2 of 1024 bins spanning 24 kHz.
bins[2] = -10;
check(
  'a loud bass note fills the first bar alone',
  levelBars(bins, SAMPLE_RATE) === `█${' '.repeat(7)}`,
  JSON.stringify(levelBars(bins, SAMPLE_RATE)),
);

function titleBlock(title: string): Buffer {
  const text = Buffer.from(`StreamTitle='${title}';`);
  const size = Math.ceil(text.length / 16);
  return Buffer.concat([Buffer.from([size]), text, Buffer.alloc(size * 16 - text.length)]);
}
const audio = ['AAAAAAAA', 'BBBBBBBB', 'CCCCCCCC', 'DDDDDDDD'];
const stream = Buffer.concat([
  Buffer.from(audio[0]),
  titleBlock('Kerri Chandler – Rain'),
  Buffer.from(audio[1]),
  Buffer.from([0]),
  Buffer.from(audio[2]),
  titleBlock('Kerri Chandler – Rain'),
  Buffer.from(audio[3]),
  titleBlock('Larry Heard – Can You Feel It'),
]);
const expectedTitles = ['Kerri Chandler – Rain', 'Larry Heard – Can You Feel It'];

const byteAtATime: string[] = [];
const demuxer = new IcyDemuxer(INTERVAL, (title) => byteAtATime.push(title));
const pieces = [...stream].map((byte) => demuxer.push(Uint8Array.of(byte)));
const joined = Buffer.concat(pieces).toString();
check(
  'titles split across any chunk boundary come out of the audio, each reported once',
  joined === audio.join('') && JSON.stringify(byteAtATime) === JSON.stringify(expectedTitles),
  JSON.stringify({ joined, byteAtATime }),
);

const closed: string[] = [];
// Like some real stations, it refuses a client that sends no User-Agent of its own.
const server = http.createServer((req, res) => {
  if (!req.headers['user-agent'] || req.headers['user-agent'] === 'node') {
    res.writeHead(403).end();
    return;
  }
  req.on('close', () => closed.push(req.url ?? ''));
  const titles = req.headers['icy-metadata'] === '1';
  res.writeHead(200, { 'Content-Type': 'audio/mpeg', ...(titles && { 'icy-metaint': String(INTERVAL) }) });
  if (req.url === '/endless') res.write(titles ? stream : Buffer.from(audio.join('')));
  else res.end(titles ? stream : Buffer.from(audio.join('')));
});
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address() as AddressInfo;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bifrost-radio-'));
const channels = path.join(dir, 'channels.json');
fs.writeFileSync(
  channels,
  JSON.stringify([
    { name: 'Finite', url: `http://127.0.0.1:${port}/finite` },
    { name: 'Endless', url: `http://127.0.0.1:${port}/endless` },
  ]),
);

try {
  const titles: string[] = [];
  const response = await relayStation(channels, 0, (title) => titles.push(title));
  const body = await response.text();
  check(
    'a station is relayed without its title blocks, and its titles are reported',
    response.status === 200 && body === audio.join('') && JSON.stringify(titles) === JSON.stringify(expectedTitles),
    JSON.stringify({ status: response.status, body, titles }),
  );

  const missing = await relayStation(channels, 5, () => {});
  check('a channel number past the list is refused', missing.status === 404, String(missing.status));

  await relayStation(channels, 1, () => {});
  await relayStation(channels, 0, () => {}).then((r) => r.text());
  await new Promise((resolve) => setTimeout(resolve, 100));
  check('tuning another station ends the last one', closed.includes('/endless'), JSON.stringify(closed));
} finally {
  server.closeAllConnections();
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
