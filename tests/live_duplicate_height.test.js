/** @jest-environment node */
import { afterEach, describe, expect, test } from '@jest/globals';
import { getRepresentations } from '../injected/state.js';
import { createHlsHarness, TRANSPORTS } from './helpers/hls-harness.js';

// Anonymized capture-derived master from a CBS affiliate live stream: plain
// HLS that lists two 1080p AVC renditions. Chrome's player settles on the
// lower-bitrate one. Host, path and token are synthetic.
const origin = 'https://playlist.example.test';
const masterUrl = `${origin}/spl/hls/master.m3u8?token=synthetic`;
const media = bandwidth => `${origin}/mpl/1000/${bandwidth}/media.m3u8?CMCD=br%3D5743%2Cot%3Dm%2Cst%3Dl`;
const master = [
  '#EXTM3U',
  '#EXT-X-VERSION:3',
  '#EXT-X-STREAM-INF:BANDWIDTH=1553760,CODECS="avc1.4d001e,mp4a.40.2",RESOLUTION=640x360',
  '/mpl/1000/1553760/media.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=9858170,CODECS="avc1.64002a,mp4a.40.2",RESOLUTION=1920x1080',
  '/mpl/1000/9858170/media.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=5743360,CODECS="avc1.640028,mp4a.40.2",RESOLUTION=1920x1080',
  '/mpl/1000/5743360/media.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=3659760,CODECS="avc1.64001f,mp4a.40.2",RESOLUTION=1280x720',
  '/mpl/1000/3659760/media.m3u8',
  ''
].join('\n');

let harness;
afterEach(() => harness?.close());

describe.each(TRANSPORTS)('two 1080p renditions over %s', transport => {
  test('keeps every same-height rendition as a variant of one row, highest bitrate first', async () => {
    harness = createHlsHarness(transport);
    await harness.load(master, masterUrl, { forceMax: true });

    const ladder = getRepresentations();
    expect(ladder.map(rep => rep.height)).toEqual([1080, 720, 360]);
    expect(ladder[0].bandwidth).toBe(9858170);
    expect(ladder[0].variants.map(rep => rep.bandwidth)).toEqual([9858170, 5743360]);
  });

  test('the player switching to the lower 1080p rendition keeps the ladder and Max moves it to the top one', async () => {
    harness = createHlsHarness(transport);
    await harness.load(master, masterUrl, { forceMax: true });
    const resetsAfterMaster = harness.messages('PQI_STREAM_RESET').length;

    const sent = await harness.request(media(5743360));

    expect(harness.messages('PQI_STREAM_RESET')).toHaveLength(resetsAfterMaster);
    expect(getRepresentations()).toHaveLength(3);
    expect(sent.pathname).toBe('/mpl/1000/9858170/media.m3u8');
  });

  test('a manual 720p pick redirects the lower 1080p rendition to 720p', async () => {
    harness = createHlsHarness(transport);
    await harness.load(master, masterUrl, { forcedHeight: 720 });

    const sent = await harness.request(media(5743360));

    expect(getRepresentations()).toHaveLength(3);
    expect(sent.pathname).toBe('/mpl/1000/3659760/media.m3u8');
  });
});
