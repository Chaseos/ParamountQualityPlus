import { jest } from '@jest/globals';
import { JSDOM } from 'jsdom';
import { initNetworkHooks } from '../../injected/network-hooks.js';
import { parseManifest } from '../../injected/manifest-parser.js';
import { clearRepresentations, setConfig } from '../../injected/state.js';
import { resetInferredFallbackState } from '../../injected/inferred-vod.js';

export const TRANSPORTS = ['fetch', 'xhr'];
const MEDIA_PLAYLIST = '#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6.0,\nsegment.ts\n';

// Drives the real network hooks over fetch or XMLHttpRequest, the transport
// Paramount's player uses for HLS playlists. Any URL containing /master.m3u8
// answers with the loaded master; every other playlist is a media playlist.
export function createHlsHarness(transport, pageUrl = 'https://www.paramountplus.com/live-tv/') {
  const dom = new JSDOM('', { url: pageUrl });
  for (const key of ['window', 'document', 'DOMParser', 'XMLSerializer']) {
    globalThis[key] = key === 'window' ? dom.window : dom.window[key];
  }
  window.postMessage = jest.fn();
  let master = '';
  const sent = [];
  const body = url => (url.includes('/master.m3u8') ? master : MEDIA_PLAYLIST);

  class PlaylistXhr extends dom.window.EventTarget {
    constructor() { super(); this.readyState = 0; this.status = 0; this.responseURL = ''; this.responseType = ''; }
    open(method, url) { this.url = String(url); this.readyState = 1; }
    setRequestHeader() {}
    getResponseHeader(name) { return String(name).toLowerCase() === 'content-type' ? 'application/vnd.apple.mpegurl' : null; }
    getAllResponseHeaders() { return 'content-type: application/vnd.apple.mpegurl\r\n'; }
    get responseText() { return this.readyState === 4 ? body(this.url) : ''; }
    get response() { return this.responseText; }
    get responseXML() { return null; }
    send() {
      sent.push(this.url);
      this.status = 200; this.readyState = 4; this.responseURL = this.url;
      this.dispatchEvent(new dom.window.Event('readystatechange'));
      this.dispatchEvent(new dom.window.Event('load'));
    }
  }
  globalThis.XMLHttpRequest = window.XMLHttpRequest = PlaylistXhr;
  window.fetch = jest.fn(async resource => {
    const url = typeof resource === 'string' ? resource : resource.url;
    sent.push(url);
    const response = new Response(body(url), { headers: { 'content-type': 'application/vnd.apple.mpegurl' } });
    Object.defineProperty(response, 'url', { value: url });
    return response;
  });

  clearRepresentations();
  resetInferredFallbackState();
  initNetworkHooks({ parseManifest, analyzeUrl: jest.fn() });

  const request = async url => {
    if (transport === 'fetch') await window.fetch(url);
    else {
      const xhr = new XMLHttpRequest();
      xhr.open('GET', url);
      xhr.send();
    }
    return new URL(sent.at(-1));
  };

  return {
    request,
    async load(masterText, masterUrl, config) {
      master = masterText;
      setConfig({ ...config, enableRetries: false, enablePrefetch: false });
      await request(masterUrl);
    },
    messages: type => window.postMessage.mock.calls.map(([message]) => message).filter(message => message?.type === type),
    close: () => dom.window.close()
  };
}
