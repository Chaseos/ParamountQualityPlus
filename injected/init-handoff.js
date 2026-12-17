import { replaceResponseBody } from './manifest-response.js';

// MediaSource decodes each media segment with the initialization segment last
// appended to its SourceBuffer. A player fetches a new initialization only when
// its own adaptation switches, so a selection made during playback that moves
// media requests to another rendition (or back to the player's own) would be
// decoded with the previous rendition's decoder setup.
//
// The decision is made where it is true: in SourceBuffer.appendBuffer, in the
// player's own append order. The network side only identifies media segments
// (by their moof box) and keeps each rendition's initialization bytes ready, so
// reordered, discarded or player-cached data cannot mislead it.

const MAX_INIT_BYTES = 1024 * 1024;
const MAX_MEDIA_ENTRIES = 512;
const MAX_INIT_ENTRIES = 64;

function readBoxes(bytes) {
  const boxes = [];
  let offset = 0;
  while (offset + 8 <= bytes.length) {
    let size = ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
    const type = String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);
    if (size === 1) {
      if (offset + 16 > bytes.length) break;
      size = Number((BigInt(((bytes[offset + 8] << 24) | (bytes[offset + 9] << 16) | (bytes[offset + 10] << 8) | bytes[offset + 11]) >>> 0) << 32n) |
        BigInt(((bytes[offset + 12] << 24) | (bytes[offset + 13] << 16) | (bytes[offset + 14] << 8) | bytes[offset + 15]) >>> 0));
    } else if (size === 0) size = bytes.length - offset;
    if (size < 8) break;
    boxes.push({ type, start: offset, end: offset + size });
    offset += size;
  }
  return boxes;
}

function hash(bytes, start = 0, end = bytes.length) {
  let value = 0x811c9dc5;
  for (let index = start; index < end; index++) value = Math.imul(value ^ bytes[index], 0x01000193);
  return (value >>> 0).toString(16);
}

// The end of the initialization (ftyp/moov) at the start of a buffer, or 0.
function initializationEnd(bytes) {
  const boxes = readBoxes(bytes);
  const moov = boxes.find(box => box.type === 'moov');
  if (!moov || moov.end > bytes.length || boxes.slice(0, boxes.indexOf(moov)).some(box => box.type === 'moof')) return 0;
  return moov.end;
}

// A media segment is named by its moof box and the length from it onward;
// renditions of the same segment differ in sample sizes, so their moofs differ.
export function mediaFingerprint(bytes) {
  const moof = readBoxes(bytes).find(box => box.type === 'moof');
  if (!moof || moof.end > bytes.length) return null;
  return `${hash(bytes, moof.start, moof.end)}:${bytes.length - moof.start}`;
}

const toBytes = data => data instanceof ArrayBuffer ? new Uint8Array(data)
  : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : null;
// Origins differ between CDN hosts of one rendition; the path names it.
const renditionKey = rendition => rendition.initializationPath.replace(/^[a-z][a-z\d+.-]*:\/\/[^/]+/i, '');
let activeHandoff = null;
const capped = (map, limit) => { while (map.size > limit) map.delete(map.keys().next().value); };

export function createInitHandoff({ fetch, resolve, record = () => {} }) {
  const initializations = new Map(); // rendition key -> { hash, bytes }
  const pending = new Map(); // rendition key -> Promise
  const media = new Map(); // fingerprint -> { key, height }
  const buffered = new WeakMap(); // SourceBuffer -> hash of its last initialization

  function rememberInitialization(key, bytes) {
    const end = initializationEnd(bytes);
    if (!end) return;
    const initialization = bytes.slice(0, end);
    initializations.set(key, { hash: hash(initialization), bytes: initialization });
    capped(initializations, MAX_INIT_ENTRIES);
  }

  function rememberMedia(fingerprint, rendition) {
    if (!fingerprint) return;
    media.delete(fingerprint);
    media.set(fingerprint, { key: renditionKey(rendition), height: rendition.representation?.height || null });
    capped(media, MAX_MEDIA_ENTRIES);
  }

  // Started when a media request is seen, so the bytes are ready by its append.
  // A failure is recorded and retried by the next segment; it never fails the
  // segment itself, which then plays exactly as the player requested it.
  function ensureInitialization(rendition, request) {
    const key = renditionKey(rendition);
    if (initializations.has(key)) return Promise.resolve();
    if (pending.has(key)) return pending.get(key);
    const promise = (async () => {
      const response = await fetch(...request(rendition.initializationUrl));
      if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
      rememberInitialization(key, new Uint8Array(await response.arrayBuffer()));
    })().catch(error => {
      record('initialization_unavailable', { reason: error?.name === 'AbortError' ? 'cancelled' : String(error?.message || error) });
    }).finally(() => pending.delete(key));
    pending.set(key, promise);
    return promise;
  }

  // Forwards the body chunk by chunk while reading what identifies it, so the
  // player keeps progressive delivery. The record is made before the stream
  // closes, which is before the player can have the whole segment to append.
  function observeBody(response, { initialization, onComplete, ready }) {
    if (!response.body) return response;
    const reader = response.body.getReader();
    let prefix = new Uint8Array(0);
    let total = 0;
    let moofHash = null;
    let moofStart = 0;
    let collecting = true;
    const stream = new ReadableStream({
      async pull(controller) {
        const { done, value } = await reader.read();
        if (done) {
          if (initialization) onComplete(prefix, collecting);
          else if (moofHash) onComplete(`${moofHash}:${total - moofStart}`);
          await ready;
          controller.close();
          return;
        }
        total += value.length;
        if (collecting) {
          const next = new Uint8Array(prefix.length + value.length);
          next.set(prefix);
          next.set(value, prefix.length);
          prefix = next;
          if (initialization) {
            if (prefix.length > MAX_INIT_BYTES) { collecting = false; prefix = new Uint8Array(0); }
          } else {
            const moof = readBoxes(prefix).find(box => box.type === 'moof');
            if (moof && moof.end <= prefix.length) {
              moofHash = hash(prefix, moof.start, moof.end);
              moofStart = moof.start;
              collecting = false;
              prefix = new Uint8Array(0);
            } else if (prefix.length > MAX_INIT_BYTES) { collecting = false; prefix = new Uint8Array(0); }
          }
        }
        controller.enqueue(value);
      },
      cancel(reason) { return reader.cancel(reason); }
    });
    return replaceResponseBody(response, stream);
  }

  return {
    // Completed fetch responses. `requestedUrl` is the URL actually sent.
    observeFetch(args, method, requestedUrl, response) {
      if (method !== 'GET' || response?.status !== 200 ||
          new Headers(args[1]?.headers || args[0]?.headers).has('Range')) return response;
      const rendition = resolve(requestedUrl);
      if (!rendition) return response;
      if (rendition.role === 'initialization') {
        return observeBody(response, {
          initialization: true,
          onComplete: (bytes, complete) => { if (complete) rememberInitialization(renditionKey(rendition), bytes); }
        });
      }
      const [resource, options] = args;
      const ready = ensureInitialization(rendition, url => [resource instanceof Request ? new Request(url, resource) : url, options]);
      return observeBody(response, { initialization: false, onComplete: fingerprint => rememberMedia(fingerprint, rendition), ready });
    },

    // An XHR is observed from open(); its listener runs before the player's
    // load handler, so the segment is known before the player can append it.
    observeXhr(xhr, method, url) {
      if (String(method).toUpperCase() !== 'GET') return;
      const rendition = resolve(url);
      if (!rendition) return;
      if (rendition.role === 'media') ensureInitialization(rendition, initUrl => [initUrl]);
      const done = () => {
        if (xhr.readyState !== 4) return;
        xhr.removeEventListener('readystatechange', done);
        if (xhr.status !== 200 || xhr._pqi_qualityRange) return;
        const bytes = toBytes(xhr.response);
        if (!bytes) return;
        if (rendition.role === 'initialization') rememberInitialization(renditionKey(rendition), bytes);
        else rememberMedia(mediaFingerprint(bytes), rendition);
      };
      xhr.addEventListener('readystatechange', done);
    },

    // Returns what to append in place of `data`.
    prepareAppend(sourceBuffer, data) {
      const bytes = toBytes(data);
      if (!bytes) return data;
      const end = initializationEnd(bytes);
      if (end) {
        buffered.set(sourceBuffer, hash(bytes, 0, end));
        return data;
      }
      const fingerprint = mediaFingerprint(bytes);
      const segment = fingerprint && media.get(fingerprint);
      // Without an observed initialization the buffer's state is unknown.
      const current = buffered.get(sourceBuffer);
      if (!segment || current === undefined) return data;
      const initialization = initializations.get(segment.key);
      if (!initialization) {
        record('initialization_unavailable', { reason: 'not-ready', height: segment.height });
        return data;
      }
      if (initialization.hash === current) return data;
      const combined = new Uint8Array(initialization.bytes.length + bytes.length);
      combined.set(initialization.bytes);
      combined.set(bytes, initialization.bytes.length);
      buffered.set(sourceBuffer, initialization.hash);
      record('initialization_handoff', { height: segment.height });
      return combined;
    },

    // The page has one appendBuffer; a re-injected script takes it over.
    install(prototype) {
      activeHandoff = this;
      const original = prototype?.appendBuffer;
      if (typeof original !== 'function' || original._pqi_initHandoff) return;
      const appendBuffer = function (data) {
        let next = data;
        try { next = activeHandoff.prepareAppend(this, data); } catch { next = data; }
        return original.call(this, next);
      };
      appendBuffer._pqi_initHandoff = true;
      prototype.appendBuffer = appendBuffer;
    }
  };
}
