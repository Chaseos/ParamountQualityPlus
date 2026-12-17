/** @jest-environment node */
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { JSDOM } from 'jsdom';
import { createServer } from 'node:http';
import { createInitHandoff, mediaFingerprint } from '../injected/init-handoff.js';
import { initNetworkHooks } from '../injected/network-hooks.js';
import { parseManifest } from '../injected/manifest-parser.js';
import { getTemplateRendition, resetInferredFallbackState } from '../injected/rewriter.js';
import { clearRepresentations, getRepresentations, setConfig } from '../injected/state.js';

// Synthetic ladder shaped like a templated VOD trailer: one directory per
// rendition, each with its own init.mp4 and seg_$Number$.m4s.
const RENDITIONS = { 360: 'SYNTHETIC_TRAILER_375', 720: 'SYNTHETIC_TRAILER_3000', 1080: 'SYNTHETIC_TRAILER_4500' };
const HEIGHTS = [360, 720, 1080];
const WIDTH = { 360: 640, 720: 1280, 1080: 1920 };
let root = 'https://cdn.example.test/media/SYNTHETIC_TRAILER';
const manifest = () => `<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT60S">
  <Period id="0">
    <AdaptationSet mimeType="video/mp4" codecs="avc1.640028">
      ${HEIGHTS.map((height, index) => `
      <Representation id="${index}" width="${WIDTH[height]}" height="${height}" bandwidth="${[463973, 3078393, 4464754][index]}">
        <SegmentTemplate timescale="24000" startNumber="1" initialization="${RENDITIONS[height]}/init.mp4" media="${RENDITIONS[height]}/seg_$Number$.m4s">
          <SegmentTimeline><S d="144144" r="9"/></SegmentTimeline>
        </SegmentTemplate>
      </Representation>`).join('')}
    </AdaptationSet>
    <AdaptationSet mimeType="audio/mp4" codecs="mp4a.40.2">
      <Representation id="a" bandwidth="130389">
        <SegmentTemplate timescale="48000" startNumber="1" initialization="audio_128/init.mp4" media="audio_128/seg_$Number$.m4s">
          <SegmentTimeline><S d="288768" r="9"/></SegmentTimeline>
        </SegmentTemplate>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;
const initUrl = height => `${root}/${RENDITIONS[height]}/init.mp4`;
const segUrl = (height, number) => `${root}/${RENDITIONS[height]}/seg_${number}.m4s`;

// Minimal fragmented MP4: an init names its rendition in moov; a media segment
// names rendition and number in moof (as real sample sizes would differ).
const text = value => new TextEncoder().encode(value);
const box = (type, payload = new Uint8Array(0)) => {
  const bytes = new Uint8Array(8 + payload.length);
  new DataView(bytes.buffer).setUint32(0, bytes.length);
  bytes.set(text(type), 4);
  bytes.set(payload, 8);
  return bytes;
};
const concat = (...parts) => {
  const bytes = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) { bytes.set(part, offset); offset += part.length; }
  return bytes;
};
const initBytes = height => concat(box('ftyp', text('isom')), box('moov', text(`avc1:${height}`)));
const mediaBytes = (height, number) => concat(box('styp', text('msdh')), box('moof', text(`${height}:${number}:${'x'.repeat(height / 40)}`)), box('mdat', text(`${height}/${number}`)));
const bytesFor = url => {
  const height = Number(Object.entries(RENDITIONS).find(([, dir]) => url.includes(`/${dir}/`))?.[0]);
  const number = url.match(/seg_(\d+)\.m4s/)?.[1];
  return number ? mediaBytes(height, Number(number)) : initBytes(height);
};

// A SourceBuffer decodes media with the last initialization appended to it.
function fakeSourceBufferClass() {
  return class FakeSourceBuffer {
    constructor() { this.initialized = null; this.decoded = []; }
    appendBuffer(data) {
      const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      let offset = 0;
      while (offset + 8 <= bytes.length) {
        const size = new DataView(bytes.buffer, bytes.byteOffset + offset).getUint32(0);
        const type = new TextDecoder().decode(bytes.subarray(offset + 4, offset + 8));
        const payload = new TextDecoder().decode(bytes.subarray(offset + 8, offset + size));
        if (type === 'moov') this.initialized = Number(payload.split(':')[1]);
        if (type === 'moof') this.decoded.push({ media: Number(payload.split(':')[0]), init: this.initialized });
        offset += size;
      }
    }
  };
}

const okResponse = (url, body = bytesFor(url)) => {
  const response = new Response(body, { status: 200 });
  Object.defineProperty(response, 'url', { value: url });
  return response;
};
const readAll = async response => new Uint8Array(await response.arrayBuffer());

let dom;
beforeEach(() => {
  dom = new JSDOM('', { url: 'https://www.example.test/' });
  for (const key of ['window', 'document', 'DOMParser', 'XMLSerializer', 'XMLHttpRequest']) {
    globalThis[key] = key === 'window' ? dom.window : dom.window[key];
  }
  root = 'https://cdn.example.test/media/SYNTHETIC_TRAILER';
  clearRepresentations();
  resetInferredFallbackState();
  parseManifest(manifest(), `${root}/manifest.mpd`);
});
afterEach(() => dom.window.close());

describe('getTemplateRendition', () => {
  test('names the rendition and its initialization for media and init requests', () => {
    const media = getTemplateRendition(`${segUrl(360, 4)}?CMCD=ot%3Dv`);
    expect(media).toMatchObject({ role: 'media', initializationPath: initUrl(360), initializationUrl: `${initUrl(360)}?CMCD=ot%3Dv` });
    expect(media.representation.height).toBe(360);
    expect(getTemplateRendition(initUrl(1080))).toMatchObject({ role: 'initialization', initializationPath: initUrl(1080) });
  });

  test('a shared $RepresentationID$ template resolves to the whole rendition directory in the URL', () => {
    const shared = ['1', '11'].map(id => ({
      id: `s0-${id}`, rawId: id, height: Number(id) * 100, streamKey: 's',
      template: '$RepresentationID$/seg_$Number$.m4s', initialization: '$RepresentationID$/init.mp4'
    }));
    expect(getTemplateRendition('https://cdn.example.test/v/11/seg_7.m4s', shared).representation.rawId).toBe('11');
    expect(getTemplateRendition('https://cdn.example.test/v/11/init.mp4', shared).representation.rawId).toBe('11');
    expect(getTemplateRendition('https://cdn.example.test/v/1/seg_7.m4s', shared).representation.rawId).toBe('1');
  });

  test('audio, unrelated media and malformed input are not renditions', () => {
    expect(getTemplateRendition(`${root}/audio_128/seg_3.m4s`)).toBeNull();
    expect(getTemplateRendition('https://cdn.example.test/other/seg_3.m4s')).toBeNull();
    expect(getTemplateRendition(undefined)).toBeNull();
  });
});

function createHarness({ fetch = jest.fn(async url => okResponse(url)) } = {}) {
  const record = jest.fn();
  const handoff = createInitHandoff({ fetch, resolve: url => getTemplateRendition(url), record });
  const SourceBuffer = fakeSourceBufferClass();
  handoff.install(SourceBuffer.prototype);
  return { handoff, record, fetch, buffer: new SourceBuffer(), SourceBuffer };
}
const serve = (handoff, url, options) => handoff.observeFetch(options ? [url, options] : [url], 'GET', url, okResponse(url));

describe('initialization handoff at append time', () => {
  // Seeded so a failure reproduces. Requests complete in any order, the player
  // appends in its own order, drops segments (seeks, abandoned requests),
  // switches renditions (fetching or re-appending a cached init) and the
  // viewer changes the selection, including back to Auto.
  test('every media segment decodes under its own rendition across random sessions', async () => {
    let seed = 11;
    const random = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    const pick = list => list[Math.floor(random() * list.length)];
    for (let session = 0; session < 150; session++) {
      const { handoff, buffer } = createHarness();
      let playerRendition = pick(HEIGHTS);
      let selection = random() < 0.5 ? null : pick(HEIGHTS);
      const cachedInits = new Map(); // what the player received per requested rendition
      const queue = []; // append order: { kind, requested, served, bytes, done }
      const inFlight = [];
      const request = (kind, number) => {
        const served = selection ?? playerRendition;
        const item = { kind, requested: playerRendition, url: kind === 'init' ? initUrl(served) : segUrl(served, number), bytes: null };
        queue.push(item);
        inFlight.push(item);
      };
      const complete = async item => {
        inFlight.splice(inFlight.indexOf(item), 1);
        item.bytes = await readAll(serve(handoff, item.url));
        if (item.kind === 'init') cachedInits.set(item.requested, item.bytes);
      };
      const appendReady = () => {
        while (queue.length && queue[0].bytes) buffer.appendBuffer(queue.shift().bytes);
      };
      request('init');
      let number = 1;
      for (let step = 0; step < 60; step++) {
        const action = random();
        if (action < 0.35) request('media', number++);
        else if (action < 0.6 && inFlight.length) await complete(pick(inFlight));
        else if (action < 0.7) appendReady();
        else if (action < 0.78) selection = random() < 0.3 ? null : pick(HEIGHTS);
        else if (action < 0.86) {
          const media = queue.filter(item => item.kind === 'media');
          if (media.length) {
            const dropped = pick(media);
            queue.splice(queue.indexOf(dropped), 1);
            if (inFlight.includes(dropped)) inFlight.splice(inFlight.indexOf(dropped), 1);
          }
        } else if (action < 0.93) {
          playerRendition = pick(HEIGHTS);
          request('init');
        } else if (cachedInits.size) {
          // Switch back to a rendition whose init the player keeps in memory.
          playerRendition = pick([...cachedInits.keys()]);
          queue.push({ kind: 'cached', bytes: cachedInits.get(playerRendition) });
        }
      }
      while (inFlight.length) await complete(inFlight[0]);
      appendReady();
      for (const entry of buffer.decoded) expect(entry.init).toBe(entry.media);
    }
  });

  test('a matching buffer gets nothing added, and an unknown buffer is left alone', async () => {
    const { handoff, buffer, SourceBuffer, fetch, record } = createHarness();
    const fresh = new SourceBuffer();
    fresh.appendBuffer(await readAll(serve(handoff, segUrl(360, 1))));
    expect(fresh.decoded).toEqual([{ media: 360, init: null }]);
    buffer.appendBuffer(await readAll(serve(handoff, initUrl(1080))));
    buffer.appendBuffer(await readAll(serve(handoff, segUrl(1080, 2))));
    expect(buffer.decoded).toEqual([{ media: 1080, init: 1080 }]);
    expect(record).not.toHaveBeenCalledWith('initialization_handoff', expect.anything());
    expect(fetch).toHaveBeenCalledTimes(1); // only the 360 init, for the unknown buffer's segment
  });

  test('buffers are tracked separately and a rendition is named by path, not host', async () => {
    const { handoff, buffer, SourceBuffer, record } = createHarness();
    const other = new SourceBuffer();
    buffer.appendBuffer(await readAll(serve(handoff, initUrl(720))));
    other.appendBuffer(initBytes(360));
    const failover = segUrl(720, 3).replace('cdn.example.test', 'backup.example.test');
    buffer.appendBuffer(await readAll(serve(handoff, failover)));
    expect(buffer.decoded).toEqual([{ media: 720, init: 720 }]);
    expect(record).not.toHaveBeenCalledWith('initialization_handoff', expect.anything());
  });

  test('ranged, failed and non-GET responses pass through untouched', async () => {
    const { handoff, fetch } = createHarness();
    const ranged = okResponse(segUrl(360, 1));
    expect(handoff.observeFetch([segUrl(360, 1), { headers: { Range: 'bytes=0-9' } }], 'GET', segUrl(360, 1), ranged)).toBe(ranged);
    const failed = new Response('', { status: 404 });
    expect(handoff.observeFetch([segUrl(360, 1)], 'GET', segUrl(360, 1), failed)).toBe(failed);
    const head = okResponse(segUrl(360, 1));
    expect(handoff.observeFetch([segUrl(360, 1)], 'HEAD', segUrl(360, 1), head)).toBe(head);
    expect(fetch).not.toHaveBeenCalled();
  });

  test('a failed initialization leaves the segment as requested and is retried later', async () => {
    const fetch = jest.fn(async () => new Response('', { status: 403 }));
    const { handoff, buffer, record } = createHarness({ fetch });
    buffer.appendBuffer(await readAll(serve(handoff, initUrl(1080))));
    const segment = await readAll(serve(handoff, segUrl(360, 1)));
    expect(segment).toEqual(mediaBytes(360, 1));
    buffer.appendBuffer(segment);
    expect(record).toHaveBeenCalledWith('initialization_unavailable', { reason: 'HTTP 403' });
    expect(record).toHaveBeenCalledWith('initialization_unavailable', { reason: 'not-ready', height: 360 });
    fetch.mockImplementation(async url => okResponse(url));
    buffer.appendBuffer(await readAll(serve(handoff, segUrl(360, 2))));
    expect(buffer.decoded.at(-1)).toEqual({ media: 360, init: 360 });
  });

  test('the initialization request carries the caller options, including a Request', async () => {
    const { handoff, fetch } = createHarness();
    const signal = new AbortController().signal;
    await readAll(serve(handoff, segUrl(720, 1), { signal, credentials: 'omit' }));
    expect(fetch).toHaveBeenLastCalledWith(initUrl(720), { signal, credentials: 'omit' });
    const request = new Request(segUrl(360, 1));
    await readAll(handoff.observeFetch([request, { signal }], 'GET', request.url, okResponse(request.url)));
    const [sent, options] = fetch.mock.calls.at(-1);
    expect(sent).toBeInstanceOf(Request);
    expect(sent.url).toBe(initUrl(360));
    expect(options).toEqual({ signal });
  });

  test('the segment body is forwarded progressively', async () => {
    const { handoff } = createHarness();
    const bytes = mediaBytes(360, 1);
    let source;
    const body = new ReadableStream({ start(controller) { source = controller; } });
    const response = handoff.observeFetch([segUrl(360, 1)], 'GET', segUrl(360, 1), okResponse(segUrl(360, 1), body));
    const reader = response.body.getReader();
    source.enqueue(bytes.subarray(0, 20));
    expect((await reader.read()).value).toEqual(bytes.subarray(0, 20));
    source.enqueue(bytes.subarray(20));
    source.close();
    expect((await reader.read()).value).toEqual(bytes.subarray(20));
    expect((await reader.read()).done).toBe(true);
    expect(mediaFingerprint(bytes)).not.toBeNull();
  });
});

describe('network hooks', () => {
  test('fetch: a quality picked mid-playback decodes even when segments complete out of order', async () => {
    const pending = new Map();
    window.fetch = jest.fn(resource => {
      const url = typeof resource === 'string' ? resource : resource.url;
      if (/seg_[34]\.m4s/.test(url)) return new Promise(resolve => pending.set(url, () => resolve(okResponse(url))));
      return Promise.resolve(okResponse(url));
    });
    window.SourceBuffer = fakeSourceBufferClass();
    initNetworkHooks({ parseManifest, analyzeUrl: jest.fn() });
    setConfig({ forceMax: true, forcedId: null, forcedHeight: null, enableRetries: false, enablePrefetch: false });
    expect(getRepresentations().map(rep => rep.height)).toEqual([1080, 720, 360]);
    const buffer = new window.SourceBuffer();

    // The player starts on 360p; Max moves its init and media to 1080p.
    buffer.appendBuffer(await readAll(await window.fetch(initUrl(360))));
    buffer.appendBuffer(await readAll(await window.fetch(segUrl(360, 1))));
    buffer.appendBuffer(await readAll(await window.fetch(segUrl(360, 2))));

    // The viewer picks 360p with two segments in flight; the later one lands first.
    setConfig({ forceMax: false, forcedId: null, forcedHeight: 360, enableRetries: false, enablePrefetch: false });
    const third = window.fetch(segUrl(360, 3));
    const fourth = window.fetch(segUrl(360, 4));
    await new Promise(resolve => setTimeout(resolve, 0));
    pending.get(segUrl(360, 4))();
    const fourthBytes = await readAll(await fourth);
    pending.get(segUrl(360, 3))();
    buffer.appendBuffer(await readAll(await third));
    buffer.appendBuffer(fourthBytes);

    // Then Auto, which the player also requests at 360p.
    setConfig({ forceMax: false, forcedId: null, forcedHeight: null, enableRetries: false, enablePrefetch: false });
    buffer.appendBuffer(await readAll(await window.fetch(segUrl(360, 5))));

    expect(buffer.decoded).toEqual([1080, 1080, 360, 360, 360].map(height => ({ media: height, init: height })));
  });

  test('XHR: segments loaded with XMLHttpRequest get the same handoff', async () => {
    const server = createServer((req, res) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.end(Buffer.from(bytesFor(`http://x${req.url}`)));
    });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    try {
      root = `http://127.0.0.1:${server.address().port}/media/SYNTHETIC_TRAILER`;
      clearRepresentations();
      parseManifest(manifest(), `${root}/manifest.mpd`);
      window.fetch = (...args) => globalThis.fetch(...args);
      window.SourceBuffer = fakeSourceBufferClass();
      initNetworkHooks({ parseManifest, analyzeUrl: jest.fn() });
      setConfig({ forceMax: true, forcedId: null, forcedHeight: null, enableRetries: false, enablePrefetch: false });
      const buffer = new window.SourceBuffer();
      const load = url => new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('GET', url);
        xhr.responseType = 'arraybuffer';
        xhr.onload = () => resolve(xhr.response);
        xhr.onerror = reject;
        xhr.send();
      });
      buffer.appendBuffer(await load(initUrl(360)));
      buffer.appendBuffer(await load(segUrl(360, 1)));
      setConfig({ forceMax: false, forcedId: null, forcedHeight: 360, enableRetries: false, enablePrefetch: false });
      const second = await load(segUrl(360, 2));
      await new Promise(resolve => setTimeout(resolve, 50)); // the init fetch started at open()
      buffer.appendBuffer(second);
      expect(buffer.decoded).toEqual([{ media: 1080, init: 1080 }, { media: 360, init: 360 }]);
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });
});
