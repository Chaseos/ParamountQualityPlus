/** @jest-environment node */
import { afterEach, describe, expect, test } from '@jest/globals';
import { getRepresentations, getStreamSession, setCodecSupport } from '../injected/state.js';
import { getVideoCodecFamily, selectRepresentation } from '../injected/stream-model.js';
import { createHlsHarness, TRANSPORTS } from './helpers/hls-harness.js';

// Synthetic plain-HLS masters shaped like the live affiliate streams: one
// stream, renditions on a playlist host, optional side playlists (audio,
// subtitles, trick play, thumbnails) and optional backup servers.
const PRIMARY = 'https://playlist.example.test';
const BACKUP = 'https://backup.example.test';
const MASTER_URL = `${PRIMARY}/live/master.m3u8?token=synthetic`;
const HEIGHTS = [2160, 1440, 1080, 720, 576, 540, 432, 360, 270, 234];
const CODECS = { avc: 'avc1.640028', hevc: 'hvc1.2.4.L123.B0' };

let harness;
afterEach(() => {
  harness?.close();
  setCodecSupport({});
});

const playlist = (origin, path) => `${origin}${path}${path.includes('?') ? '&' : '?'}CMCD=st%3Dl`;
const streamInf = ({ bandwidth, width, height, codec, audio, subtitles }) =>
  `#EXT-X-STREAM-INF:BANDWIDTH=${bandwidth},CODECS="${CODECS[codec]},mp4a.40.2"` +
  (width ? `,RESOLUTION=${width}x${height}` : '') +
  (audio ? ',AUDIO="aud"' : '') + (subtitles ? ',SUBTITLES="subs"' : '');
const resets = () => harness.messages('PQI_STREAM_RESET').length;

describe.each(TRANSPORTS)('side playlists, backup servers and guessed heights over %s', transport => {
  test('audio, subtitle, trick-play and thumbnail playlists the master declares never clear the ladder', async () => {
    harness = createHlsHarness(transport);
    await harness.load([
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",DEFAULT=YES,URI="/live/audio_en/media.m3u8"',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Spanish, SAP",URI="/live/audio_es/media.m3u8"',
      '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",URI="/live/subs_en/media.m3u8"',
      streamInf({ bandwidth: 6000000, width: 1920, height: 1080, codec: 'avc', audio: true, subtitles: true }),
      '/live/1080/media.m3u8',
      streamInf({ bandwidth: 3000000, width: 1280, height: 720, codec: 'avc', audio: true, subtitles: true }),
      '/live/720/media.m3u8',
      '#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=200000,RESOLUTION=1920x1080,CODECS="avc1.640028",URI="/live/iframe/media.m3u8"',
      '#EXT-X-IMAGE-STREAM-INF:BANDWIDTH=50000,RESOLUTION=320x180,CODECS="jpeg",URI="/live/thumbs/media.m3u8"',
      ''
    ].join('\n'), MASTER_URL, { forcedHeight: 720 });
    const resetsAfterMaster = resets();

    for (const path of ['/live/audio_es/media.m3u8', '/live/subs_en/media.m3u8', '/live/iframe/media.m3u8', '/live/thumbs/media.m3u8']) {
      expect((await harness.request(playlist(PRIMARY, path))).pathname).toBe(path);
    }
    const sent = await harness.request(playlist(PRIMARY, '/live/1080/media.m3u8'));

    expect(resets()).toBe(resetsAfterMaster);
    expect(getRepresentations().map(rep => rep.height)).toEqual([1080, 720]);
    expect(sent.pathname).toBe('/live/720/media.m3u8');
  });

  test('a backup server carrying the best rendition keeps the player on it, with its own query', async () => {
    harness = createHlsHarness(transport);
    await harness.load([
      '#EXTM3U',
      streamInf({ bandwidth: 6000000, width: 1920, height: 1080, codec: 'avc' }),
      '/live/1080/media.m3u8',
      streamInf({ bandwidth: 6000000, width: 1920, height: 1080, codec: 'avc' }),
      `${BACKUP}/live/1080/media.m3u8`,
      streamInf({ bandwidth: 3000000, width: 1280, height: 720, codec: 'avc' }),
      '/live/720/media.m3u8',
      ''
    ].join('\n'), MASTER_URL, { forceMax: true });

    const backupRequest = `${BACKUP}/live/1080/media.m3u8?token=refreshed&CMCD=st%3Dl`;
    expect((await harness.request(backupRequest)).toString()).toBe(backupRequest);

    // A lower rendition still moves up, to the best 1080p.
    expect((await harness.request(playlist(PRIMARY, '/live/720/media.m3u8'))).pathname).toBe('/live/1080/media.m3u8');
    expect(getRepresentations()).toHaveLength(2);
  });

  test('a declared 1080p outranks a higher-bitrate rendition whose height was guessed', async () => {
    harness = createHlsHarness(transport);
    await harness.load([
      '#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=5000000,CODECS="avc1.640028,mp4a.40.2"',
      '/live/unlabeled/media.m3u8',
      streamInf({ bandwidth: 4000000, width: 1920, height: 1080, codec: 'avc' }),
      '/live/1080/media.m3u8',
      streamInf({ bandwidth: 1500000, width: 960, height: 540, codec: 'avc' }),
      '/live/540/media.m3u8',
      ''
    ].join('\n'), MASTER_URL, { forceMax: true });

    expect(getRepresentations()[0]).toMatchObject({ height: 1080, bandwidth: 4000000 });
    expect((await harness.request(playlist(PRIMARY, '/live/540/media.m3u8'))).pathname).toBe('/live/1080/media.m3u8');
    expect((await harness.request(playlist(PRIMARY, '/live/unlabeled/media.m3u8'))).pathname).toBe('/live/1080/media.m3u8');
  });

  test('renditions that share a path and differ by query are switched by that query', async () => {
    harness = createHlsHarness(transport);
    await harness.load([
      '#EXTM3U',
      streamInf({ bandwidth: 6000000, width: 1920, height: 1080, codec: 'avc' }),
      '/live/index.m3u8?br=6000&token=synthetic',
      streamInf({ bandwidth: 3000000, width: 1280, height: 720, codec: 'avc' }),
      '/live/index.m3u8?br=3000&token=synthetic',
      ''
    ].join('\n'), MASTER_URL, { forceMax: true });

    const moved = await harness.request(playlist(PRIMARY, '/live/index.m3u8?br=3000&token=synthetic'));
    expect(moved.searchParams.get('br')).toBe('6000');

    // Already on the target: the player's own query, refreshed token included, is kept.
    const own = playlist(PRIMARY, '/live/index.m3u8?br=6000&token=refreshed');
    expect((await harness.request(own)).toString()).toBe(own);
  });

  test('an address that does not parse is ignored instead of breaking requests', async () => {
    harness = createHlsHarness(transport);
    await harness.load([
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Broken",URI="http://exa mple.test/audio.m3u8"',
      streamInf({ bandwidth: 6000000, width: 1920, height: 1080, codec: 'avc', audio: true }),
      '/live/1080/media.m3u8',
      streamInf({ bandwidth: 3000000, width: 1280, height: 720, codec: 'avc', audio: true }),
      '/live/720/media.m3u8',
      ''
    ].join('\n'), MASTER_URL, { forcedHeight: 720 });

    // An undeclared playlist from another stream still resets cleanly.
    const other = await harness.request('https://other.example.test/live/media.m3u8');
    expect(other.hostname).toBe('other.example.test');
    expect(getRepresentations()).toHaveLength(0);
  });

  test('the playlists a stream declares cannot be changed through the session', async () => {
    harness = createHlsHarness(transport);
    expect(Object.isFrozen(getStreamSession().declaredPlaylists)).toBe(true);
    await harness.load(['#EXTM3U', streamInf({ bandwidth: 6000000, width: 1920, height: 1080, codec: 'avc' }),
      '/live/1080/media.m3u8', ''].join('\n'), MASTER_URL, { forceMax: true });
    expect(Object.isFrozen(getStreamSession().declaredPlaylists)).toBe(true);
  });
});

describe.each(TRANSPORTS)('Google DAI live stats over %s', transport => {
  const dai = (variant, bandwidth) =>
    `https://dai.google.com/linear/hls/pa/event/EID/stream/SID/variant/${variant}/bandwidth/${bandwidth}.m3u8`;

  test('a same-height duplicate rendition reports its own height and bitrate', async () => {
    harness = createHlsHarness(transport);
    await harness.load([
      '#EXTM3U',
      streamInf({ bandwidth: 6000000, width: 1920, height: 1080, codec: 'avc' }),
      dai('aaaa1080', 6000000),
      streamInf({ bandwidth: 4500000, width: 1920, height: 1080, codec: 'avc' }),
      dai('bbbb1080', 4500000),
      streamInf({ bandwidth: 3000000, width: 1280, height: 720, codec: 'avc' }),
      dai('cccc0720', 3000000),
      ''
    ].join('\n'), 'https://dai.google.com/linear/hls/pa/event/EID/stream/SID/master.m3u8', {});

    await harness.request(dai('bbbb1080', 4500000));

    expect(harness.messages('PQI_ACTIVE_QUALITY').at(-1)?.payload).toMatchObject({
      resolution: '1080p', bitrate: 4500, daiId: 'bbbb1080'
    });
  });
});

// Seeded so a failure names the case that reproduces it.
function random(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function generateCase(seed) {
  const rand = random(seed);
  const pick = list => list[Math.floor(rand() * list.length)];
  const heights = HEIGHTS.filter(() => rand() < 0.45);
  if (!heights.length) heights.push(pick(HEIGHTS));
  const hasAudio = rand() < 0.4;
  const hasSubtitles = rand() < 0.3;
  const byQuery = rand() < 0.2;
  const renditions = [];
  let next = 1;
  for (const height of heights) {
    const count = 1 + Math.floor(rand() * 3);
    for (let i = 0; i < count; i++) {
      const codec = rand() < 0.2 ? 'hevc' : 'avc';
      const bandwidth = height * 4000 + Math.floor(rand() * 2000) * 1000;
      const rendition = {
        id: next++, height, width: rand() < 0.9 ? Math.round(height * 16 / 9) : null, codec, bandwidth,
        origin: PRIMARY, audio: hasAudio, subtitles: hasSubtitles
      };
      renditions.push(rendition);
      if (rand() < 0.15) renditions.push({ ...rendition, origin: BACKUP });
    }
  }
  const side = [];
  const lines = ['#EXTM3U'];
  if (hasAudio) {
    for (const name of ['en', 'es', 'dvs'].slice(0, 1 + Math.floor(rand() * 3))) {
      const path = `/live/audio_${name}/media.m3u8`;
      side.push(path);
      lines.push(`#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="${name}",URI="${path}"`);
    }
  }
  if (hasSubtitles) {
    side.push('/live/subs_en/media.m3u8');
    lines.push('#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="en",URI="/live/subs_en/media.m3u8"');
  }
  for (const rendition of renditions) {
    rendition.path = byQuery ? `/live/index.m3u8?r=${rendition.id}` : `/live/v${rendition.id}/media.m3u8`;
    lines.push(streamInf(rendition), rendition.origin === PRIMARY ? rendition.path : rendition.origin + rendition.path);
  }
  if (rand() < 0.3) {
    side.push('/live/iframe/media.m3u8');
    lines.push('#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=200000,RESOLUTION=1920x1080,CODECS="avc1.640028",URI="/live/iframe/media.m3u8"');
  }
  if (rand() < 0.2) {
    side.push('/live/thumbs/media.m3u8');
    lines.push('#EXT-X-IMAGE-STREAM-INF:BANDWIDTH=50000,RESOLUTION=320x180,CODECS="jpeg",URI="/live/thumbs/media.m3u8"');
  }
  const hevc = pick([true, false, null]);
  const mode = pick(['max', 'height', 'absent-height', 'auto']);
  const config = mode === 'max' ? { forceMax: true }
    : mode === 'height' ? { forcedHeight: pick(heights) }
      : mode === 'absent-height' ? { forcedHeight: pick(HEIGHTS.filter(h => !heights.includes(h))) || 1080 }
        : {};
  const requests = Array.from({ length: 12 }, () => rand() < 0.75 || !side.length
    ? { kind: 'video', rendition: pick(renditions) }
    : { kind: 'side', path: pick(side) });
  return { master: lines.join('\n') + '\n', hevc, config, requests };
}

const codecOf = rep => getVideoCodecFamily(rep.codecs);
const ranksBelow = (a, b) => Boolean(a.width) !== Boolean(b.width) ? Boolean(b.width) : a.bandwidth < b.bandwidth;
const identity = value => { const url = new URL(value); url.searchParams.delete('CMCD'); return url.toString(); };
const SEEDS = Array.from({ length: 300 }, (_, i) => i + 1);

describe.each(TRANSPORTS)('generated masters over %s', transport => {
  test.each(SEEDS)('seed %i keeps every rule', async seed => {
    const { master, hevc, config, requests } = generateCase(seed);
    harness = createHlsHarness(transport);
    setCodecSupport({ hevc });
    await harness.load(master, MASTER_URL, config);
    const ladder = getRepresentations();
    const resetsAfterMaster = resets();
    const variants = ladder.flatMap(rep => rep.variants);
    const selected = selectRepresentation(ladder, { ...config });
    const context = `seed ${seed}\n${master}`;

    expect({ context, rows: ladder.length > 0 }).toEqual({ context, rows: true });
    expect({ context, sorted: ladder.every(rep => rep.variants.every((v, i, all) => i === 0 || !ranksBelow(all[i - 1], v))) })
      .toEqual({ context, sorted: true });

    for (const request of requests) {
      const url = request.kind === 'side'
        ? playlist(PRIMARY, request.path)
        : playlist(request.rendition.origin, request.rendition.path);
      const sent = await harness.request(url);

      // The ladder survives every playlist the master named.
      expect({ context, url, rows: getRepresentations().length, resets: resets() })
        .toEqual({ context, url, rows: ladder.length, resets: resetsAfterMaster });

      if (request.kind === 'side' || !selected) {
        expect({ context, url, sent: sent.toString() }).toEqual({ context, url, sent: url });
        continue;
      }
      const source = variants.find(v => identity(v.variantUrl) === identity(url));
      if (!source) continue; // A rendition hidden as undecodable has no codec-safe target.
      const target = variants.find(v => identity(v.variantUrl) === identity(sent.toString()));

      // Every request lands on a declared rendition in the player's codec.
      expect({ context, url, sent: sent.toString(), declared: Boolean(target) })
        .toEqual({ context, url, sent: sent.toString(), declared: true });
      expect({ context, url, codec: codecOf(target) }).toEqual({ context, url, codec: codecOf(source) });

      const sameCodec = variants.filter(v => codecOf(v) === codecOf(source));
      const selectedHasCodec = selected.variants.some(v => codecOf(v) === codecOf(source));
      const expectedHeight = selectedHasCodec ? selected.height
        : Math.max(...sameCodec.filter(v => v.height <= selected.height).map(v => v.height), -Infinity);
      if (Number.isFinite(expectedHeight)) {
        expect({ context, url, height: target.height }).toEqual({ context, url, height: expectedHeight });
        // Nothing of that height and codec ranks above where it landed.
        const peers = sameCodec.filter(v => v.height === expectedHeight);
        expect({ context, url, outranked: peers.some(v => ranksBelow(target, v)) }).toEqual({ context, url, outranked: false });
        // A request already on a best-ranked rendition is left exactly as sent.
        if (source.height === expectedHeight && !peers.some(v => ranksBelow(source, v))) {
          expect({ context, url, sent: sent.toString() }).toEqual({ context, url, sent: url });
        }
      }
    }
  });
});
