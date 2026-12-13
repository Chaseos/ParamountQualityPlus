import { createQualityWatch } from './quality-watch.js';
import { createPackageDiscovery, needsPackageDiscovery } from './package-discovery.js';
import { createIndexedSession } from './indexed-session.js';
import { installManifestXhrView, replaceManifestResponse } from './manifest-response.js';
import { clearRepresentations, getConfig, getRepresentations, getStreamSession } from './state.js';
import { isManifestUrl, isSegmentUrl } from './url-utils.js';
import {
  canFallbackToOriginal,
  planRequest,
  recordAuthoritativeRewriteResult,
  recordInferredFallbackResult,
  resetInferredFallbackState
} from './rewriter.js';
import { maybePrefetchSegments } from './prefetch.js';
import { createRecoveryController } from './recovery-controller.js';
import { classifyMediaRequest, deriveStreamKey, getParamountPackaging, toUrl } from './stream-model.js';
import { diagnosticNow, recordDiagnosticEvent, recordPlaybackCheckpoint, recordRequestAttempt } from './diagnostics.js';

function changesOrigin(plan) {
  if (!plan || plan.action === 'pass-through') return false;
  const source = toUrl(plan.originalUrl, document.baseURI);
  const target = toUrl(plan.url, document.baseURI);
  return !source || !target || source.origin === 'null' || source.origin !== target.origin;
}

// Monkey-patch fetch/XMLHttpRequest to inspect and optionally rewrite network
// requests. This lets the extension force specific quality tiers while still
// falling back gracefully when a server rejects the override.
export function initNetworkHooks({ analyzeUrl, parseManifest }) {
  const ORIGINAL_FETCH = window.fetch;
  const ORIGINAL_XHR_OPEN = XMLHttpRequest.prototype.open;
  const ORIGINAL_XHR_SEND = XMLHttpRequest.prototype.send;
  const ORIGINAL_XHR_SET_HEADER = XMLHttpRequest.prototype.setRequestHeader;
  const indexed = createIndexedSession({ fetch: (...args) => ORIGINAL_FETCH.apply(window, args) });
  const discovery = createPackageDiscovery({
    fetch: (...args) => ORIGINAL_FETCH.apply(window, args), record: recordDiagnosticEvent
  });
  const qualityWatch = createQualityWatch({ discovery, getConfig, getRepresentations, record: recordDiagnosticEvent });
  let acceptedStreamKey = null;
  function acceptPlayerManifest(text, url) {
    if (classifyMediaRequest(url).isAd) return;
    const previous = getRepresentations();
    parseManifest(text, url);
    if (getRepresentations() === previous || !getRepresentations().length) return;
    const streamKey = getStreamSession().key;
    if (acceptedStreamKey && streamKey !== acceptedStreamKey) {
      discovery.reset();
      qualityWatch.reset();
    }
    acceptedStreamKey = streamKey;
    playerManifestReceived();
  }
  function playerManifestReceived() {
    discovery.authoritativeReceived();
    qualityWatch.authoritativeReceived();
  }
  function planWithDiscovery(url, allowDiscovery = true) {
    const normal = planRequest(url, { allowInference: false });
    const corrective = qualityWatch.override(url, normal, allowDiscovery);
    if (corrective) return corrective;
    if (!needsPackageDiscovery(normal, getConfig())) return normal;
    return (allowDiscovery && discovery.plan(url, getConfig(), getRepresentations())) || planRequest(url);
  }
  function observeForDiscovery(url, token, finalUrl) {
    // Only query the package of the file actually retrieved. Cross-file or
    // cross-package redirects cannot establish source compatibility.
    try {
      const requested = new URL(url, window.location.href);
      const received = new URL(finalUrl);
      if (requested.origin !== received.origin || requested.pathname !== received.pathname) return;
    } catch { return; }
    const normal = planRequest(url, { allowInference: false });
    if (!indexed.handlesManifest() && needsPackageDiscovery(normal, getConfig())) discovery.observe(finalUrl, token);
  }
  let activeStreamKey = null;
  let observationSequence = 0;
  const recordedOverrideStates = new Set();
  const recordedPassThroughReasons = new Set();
  const recordedPlaybackCheckpoints = new Set();
  const xhrInferenceProbes = new Map();

  function recordStreamCheckpoint(checkpoint, plan = {}, detail = {}) {
    const streamKey = plan?.streamKey || plan?.rejectionKey || 'unknown';
    const key = `${checkpoint}|${streamKey}|${plan?.mediaRole || 'none'}`;
    if (recordedPlaybackCheckpoints.has(key)) return;
    recordedPlaybackCheckpoints.add(key);
    recordPlaybackCheckpoint(checkpoint, {
      streamKey: plan?.streamKey || null,
      strategy: plan?.strategy || null,
      mediaRole: plan?.mediaRole || null,
      ...detail
    });
  }

  // Lets the popup explain why a selection in another codec plays lower.
  let reportedQualityCap = null;
  function reportQualityCap(plan) {
    const cap = plan?.qualityCap;
    if (!cap) return;
    const { forceMax, forcedId, forcedHeight } = getConfig();
    const key = JSON.stringify([cap, forceMax, forcedId, forcedHeight]);
    if (key === reportedQualityCap) return;
    reportedQualityCap = key;
    window.postMessage({ type: 'PQI_QUALITY_CAP', payload: cap }, '*');
  }

  const recovery = createRecoveryController({
    canFallbackToOriginal,
    recordDiagnosticEvent,
    recordCheckpoint: recordStreamCheckpoint,
    postRecovery: payload => window.postMessage({ type: 'PQI_ORIGINAL_STREAM_RECOVERY', payload }, '*')
  });

  function resetForNewContent(url) {
    if (!isManifestUrl(url)) return;

    const request = classifyMediaRequest(url);
    const hasContentIdentity = /\/vid\/[^/]+/i.test(request.url?.pathname || '');
    // Separate ad manifests must not discard the active program ladder. DAI
    // program manifests are served from an ad domain too, but their /vid/ ID
    // is a reliable title boundary and should still reset stale state.
    if (request.isAd && !hasContentIdentity) return;

    const streamKey = deriveStreamKey(url, 'manifest');
    if (!streamKey || streamKey === activeStreamKey) return;
    if (streamKey === getStreamSession().key) {
      activeStreamKey = streamKey;
      return;
    }
    // Runs inside the fetch and XHR hooks: an address that does not parse must
    // never throw into the player's request.
    const requestedUrl = toUrl(url);
    const knownUrls = [
      ...getStreamSession().declaredPlaylists,
      ...getRepresentations().flatMap(rep => rep.variants?.length ? rep.variants : [rep])
        .map(rep => rep.request?.variantUrl || rep.variantUrl)
    ];
    const isKnownPlaylist = Boolean(requestedUrl) && knownUrls.some(knownUrl => {
      const known = knownUrl ? toUrl(knownUrl, requestedUrl) : null;
      return Boolean(known) && known.origin === requestedUrl.origin && known.pathname === requestedUrl.pathname;
    });
    if (isKnownPlaylist) {
      activeStreamKey = getStreamSession().key;
      return;
    }
    activeStreamKey = streamKey;
    clearRepresentations();
    indexed.reset();
    resetInferredFallbackState();
    recordedPlaybackCheckpoints.clear();
    recovery.reset();
    xhrInferenceProbes.clear();
    recordPlaybackCheckpoint('stream_reset', { streamKey });
    window.postMessage({ type: 'PQI_STREAM_RESET', payload: { streamKey } }, '*');
  }

  function getResourceUrl(resource) {
    if (typeof resource === 'string') return resource;
    if (resource instanceof URL) return resource.toString();
    if (resource instanceof Request) return resource.url;
    return typeof resource?.url === 'string' ? resource.url : '';
  }

  function getRequestSignal(args) {
    return args[1]?.signal || args[0]?.signal || null;
  }

  function rewriteAnalyzeOptions(rewritePlan = {}, sequence = null) {
    if (!rewritePlan || rewritePlan.action === 'pass-through') return {};

    const targetHeight = Number.isFinite(Number.parseInt(rewritePlan.targetHeight, 10))
      ? Number.parseInt(rewritePlan.targetHeight, 10)
      : Number.parseInt(rewritePlan.target?.height, 10);

    const targetBitrateKbps = Number.isFinite(Number.parseInt(rewritePlan.targetBitrateKbps, 10))
      ? Number.parseInt(rewritePlan.targetBitrateKbps, 10)
      : Number.parseInt(
          (Number.isFinite(Number.parseInt(rewritePlan.target?.bandwidth, 10))
            ? rewritePlan.target.bandwidth / 1000
            : NaN),
          10
        );

    return {
      rewritten: true,
      targetHeight: Number.isFinite(targetHeight) ? targetHeight : undefined,
      targetBitrateKbps: Number.isFinite(targetBitrateKbps) ? targetBitrateKbps : undefined,
      targetSource: rewritePlan.targetSource || rewritePlan.source || 'inferred',
      source: rewritePlan.targetSource || rewritePlan.source || 'inferred',
      observationSequence: sequence
    };
  }

  function replaceResource(args, resource, newUrl) {
    if (typeof resource === 'string') {
      args[0] = newUrl;
    } else if (resource instanceof URL) {
      args[0] = new URL(newUrl);
    } else if (resource instanceof Request) {
      args[0] = new Request(newUrl, resource);
    }
  }

  function getInferredCandidates(plan) {
    return plan?.candidates?.length ? plan.candidates : [{
      url: plan.url,
      validationUrl: plan.validationUrl,
      strategy: plan.strategy,
      targetDirectory: plan.targetDirectory || null,
      profileId: plan.profileId || null
    }];
  }

  async function fetchValidatedInferredCandidate(thisArg, args, originalResource, plan) {
    const candidates = getInferredCandidates(plan);
    let lastResponse = null;
    let lastError = null;

    for (let index = 0; index < candidates.length; index++) {
      const candidate = candidates[index];
      replaceResource(args, originalResource, candidate.url);
      let response;
      try {
        response = await observedFetch(
          thisArg,
          args,
          candidate.url,
          index + 1,
          candidates.length,
          'inferred_segment'
        );
      } catch (error) {
        if (isCancelledRequest(args, error)) throw error;
        lastError = error;
        continue;
      }
      lastResponse = response;
      if (!response.ok) continue;

      let validationSucceeded = true;
      if (candidate.validationUrl) {
        try {
          const signal = getRequestSignal(args);
          const validationResponse = await ORIGINAL_FETCH(candidate.validationUrl, {
            headers: { Range: 'bytes=0-1' },
            ...(signal ? { signal } : {})
          });
          validationSucceeded = validationResponse.ok;
        } catch (error) {
          if (isCancelledRequest(args, error)) throw error;
          validationSucceeded = false;
        }
      }

      if (validationSucceeded) {
        return { response, candidate };
      }
    }

    if (!lastResponse && lastError) throw lastError;
    return { response: lastResponse, candidate: null };
  }

  function isManifestResponse(response, url) {
    const contentType = response.headers?.get?.('content-type') || '';
    return isManifestUrl(url) || contentType.includes('dash+xml') || contentType.includes('mpegurl');
  }

  function shouldPrefetch(url) {
    const request = classifyMediaRequest(url);
    const isHidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
    const isEncryptedParamountVod = request.url?.pathname.toLowerCase().includes('_cenc_precon_dash/');
    // The browser cache is keyed by the whole URL. A player that puts CMCD in
    // the query sends a different URL for every segment request, so nothing
    // fetched ahead of it could ever be reused.
    const hasQueryTelemetry = Boolean(request.url?.searchParams.has('CMCD'));
    return isSegmentUrl(url) && !request.excluded && !request.isInitialization && !request.isLive &&
      !isHidden && !isEncryptedParamountVod && !hasQueryTelemetry && getParamountPackaging(url) !== 'single-file';
  }

  async function inspectManifestResponse(response, url) {
    if (response.ok === false || !isManifestResponse(response, url)) return response;

    const inspectionStartedAt = diagnosticNow();
    try {
      const text = await response.clone().text();
      const manifestUrl = response.url || url;
      acceptPlayerManifest(text, manifestUrl);
      const selection = indexed.prepare(text, manifestUrl);
      if (!selection.supported) indexed.commit(selection);
      if (selection.supported) {
        const result = selection.text === text ? response : replaceManifestResponse(response, selection.text);
        indexed.commit(selection);
        return result;
      }
      recordDiagnosticEvent('manifest_inspection', {
        outcome: 'success',
        durationMs: Math.round((diagnosticNow() - inspectionStartedAt) * 10) / 10
      });
    } catch (error) {
      recordDiagnosticEvent('manifest_inspection', {
        outcome: 'error',
        durationMs: Math.round((diagnosticNow() - inspectionStartedAt) * 10) / 10,
        errorName: error?.name || 'Error'
      });
      console.warn('[PQI] Unable to inspect manifest; playback will continue unchanged.', error);
    }
    return response;
  }

  function getRequestMethod(args) {
    const resource = args[0];
    return String(args[1]?.method || resource?.method || 'GET').toUpperCase();
  }

  async function observedFetch(thisArg, args, urlInfo, attempt = 1, maxAttempts = 1, category = null) {
    const startedAt = diagnosticNow();
    const requestCategory = category || classifyMediaRequest(urlInfo).kind;
    try {
      const response = await ORIGINAL_FETCH.apply(thisArg, args);
      if (requestCategory !== 'unknown') {
        recordRequestAttempt({
          transport: 'fetch',
          category: requestCategory,
          url: urlInfo,
          method: getRequestMethod(args),
          attempt,
          maxAttempts,
          status: response.status,
          ok: response.ok,
          outcome: response.ok ? 'success' : 'http-error',
          durationMs: diagnosticNow() - startedAt
        });
      }
      return response;
    } catch (error) {
      if (requestCategory !== 'unknown') {
        const requestSignal = getRequestSignal(args);
        const cancelled = error?.name === 'AbortError' || requestSignal?.aborted;
        recordRequestAttempt({
          transport: 'fetch',
          category: requestCategory,
          url: urlInfo,
          method: getRequestMethod(args),
          attempt,
          maxAttempts,
          outcome: cancelled ? 'cancelled' : 'network-error',
          durationMs: diagnosticNow() - startedAt
        });
      }
      throw error;
    }
  }

  function validateInferredCandidate(candidate) {
    if (xhrInferenceProbes.has(candidate.streamKey)) return;

    // A tiny range request is sufficient to validate the inferred directory;
    // the player continues using its original segment while this is pending.
    const probe = (async () => {
      let lastStatus = null;
      for (const inferredCandidate of getInferredCandidates(candidate)) {
        const response = await ORIGINAL_FETCH(inferredCandidate.url, {
          headers: { Range: 'bytes=0-1' }
        });
        lastStatus = response.status;
        if (!response.ok) continue;

        recordInferredFallbackResult(candidate.streamKey, true, null, inferredCandidate);
        return;
      }

      recordInferredFallbackResult(candidate.streamKey, false);
      console.warn(`[PQI] Inferred XHR max-quality paths failed (${lastStatus || 'validation'}); keeping the original stream.`);
    })()
      .catch(() => {
        recordInferredFallbackResult(candidate.streamKey, false);
        console.warn('[PQI] Inferred XHR max-quality probe failed; keeping the original stream.');
      })
      .finally(() => xhrInferenceProbes.delete(candidate.streamKey));

    xhrInferenceProbes.set(candidate.streamKey, probe);
  }

  function inspectXhrManifest() {
    if (this._pqi_manifestParsed || this.readyState !== 4) return;

    const contentType = typeof this.getResponseHeader === 'function'
      ? (this.getResponseHeader('content-type') || '')
      : '';
    const isManifestResponse = (this._pqi_url && isManifestUrl(this._pqi_url)) ||
      contentType.includes('dash+xml') ||
      contentType.includes('mpegurl');
    if (!isManifestResponse) return;

    try {
      const text = this.responseType === 'document' ? new XMLSerializer().serializeToString(this.responseXML) : this.responseText;
      if (!this._pqi_manifestParsed) {
        this._pqi_manifestParsed = true;
        acceptPlayerManifest(text, this.responseURL || this._pqi_url);
      }
    } catch (error) {
      console.warn('[PQI] Unable to inspect XHR manifest; playback will continue unchanged.', error);
    }
  }

  async function fetchWithRetry(thisArg, args, isRetryable, urlInfo) {
    const config = getConfig();
    // Repeating anything but a GET could apply a request twice or reuse a
    // consumed body, so other methods get their single native attempt.
    if (!isRetryable || config.enableRetries === false || getRequestMethod(args) !== 'GET') {
      return observedFetch(thisArg, args, urlInfo);
    }

    const maxRetries = config.maxRetries ?? 3;
    for (let i = 0; i < maxRetries; i++) {
      let failure;
      try {
        const response = await observedFetch(thisArg, args, urlInfo, i + 1, maxRetries);
        const requestSignal = getRequestSignal(args);
        const retryableStatus = response.status === 408 || response.status === 429 || response.status >= 500;
        if (response.ok || requestSignal?.aborted || !retryableStatus || i === maxRetries - 1) {
          return response;
        }
        failure = `HTTP ${response.status}`;
      } catch (err) {
        const requestSignal = getRequestSignal(args);
        if (err?.name === 'AbortError' || requestSignal?.aborted || i === maxRetries - 1) throw err;
        failure = 'network error';
      }
      const host = toUrl(urlInfo, document.baseURI)?.host || 'unknown host';
      console.warn(`[PQI] Playback request to ${host} failed (${failure}). Retrying attempt ${i + 2}/${maxRetries}.`);
      await new Promise(r => setTimeout(r, 500 * Math.pow(2, i)));
    }
  }

  async function fetchOriginal(args, url, retryable, token, qualityToken) {
    try {
      const response = await fetchWithRetry(this, args, retryable, url);
      indexed.observe(url, response.ok, response.status, getRequestSignal(args)?.aborted, {
        transport: 'fetch', finalUrl: response.url, range: new Headers(args[1]?.headers || args[0]?.headers).get('Range'),
        contentRange: response.headers?.get?.('Content-Range')
      });
      if (response.ok && getRequestMethod(args) === 'GET' && !getRequestSignal(args)?.aborted) {
        qualityWatch.success(qualityToken, response.url, { range: new Headers(args[1]?.headers || args[0]?.headers).get('Range') });
      }
      if (response.ok && getRequestMethod(args) === 'GET' && !getRequestSignal(args)?.aborted) observeForDiscovery(url, token, response.url);
      return response;
    } catch (error) {
      indexed.observe(url, false, error?.name || 'network-error', isCancelledRequest(args, error), {
        transport: 'fetch', range: new Headers(args[1]?.headers || args[0]?.headers).get('Range')
      });
      throw error;
    }
  }

  function isCancelledRequest(args, error) {
    const requestSignal = getRequestSignal(args);
    return error?.name === 'AbortError' || requestSignal?.aborted;
  }

  window.fetch = async function (...args) {
    let [resource] = args;
    const originalResource = resource;
    const url = getResourceUrl(resource);
    const requestObservationSequence = ++observationSequence;
    resetForNewContent(url);
    const discoveryToken = discovery.capture();
    const qualityToken = qualityWatch.capture(url, requestObservationSequence);

    let newUrl = url;
    let rewritePlan = null;

    const config = getConfig();

    if (url && isSegmentUrl(url)) {
      const request = classifyMediaRequest(url);
      const overrideStateKey = `${Boolean(config.forceMax)}|${Boolean(config.forcedId)}|${config.forcedHeight || 'none'}`;
      if (!request.excluded && !request.isInitialization && !recordedOverrideStates.has(overrideStateKey)) {
        recordedOverrideStates.add(overrideStateKey);
        recordDiagnosticEvent('override_state', {
          forceMax: Boolean(config.forceMax),
          hasForcedId: Boolean(config.forcedId),
          forcedHeight: config.forcedHeight || null,
          representationCount: getRepresentations().length
        });
      }
    }

    if (url && (config.forceMax || config.forcedId || config.forcedHeight)) {
      // Check if it's a Segment OR a Manifest (for playlist rewriting)
      if (isSegmentUrl(url) || isManifestUrl(url)) {

        const method = getRequestMethod(args);
        const headers = new Headers(args[1]?.headers ?? resource?.headers);
        rewritePlan = planWithDiscovery(url, method === 'GET' && !headers.has('Range'));
        // A different CDN can serve a plain media request. Player-supplied
        // headers (including provider-specific tokens) belong to the original origin.
        if (changesOrigin(rewritePlan) && (Array.from(headers).length > 0 ||
            (args[1]?.credentials ?? resource?.credentials) === 'include' || !['GET', 'HEAD'].includes(method))) {
          rewritePlan = null;
        }
        reportQualityCap(rewritePlan);
        if (rewritePlan?.action === 'pass-through' &&
            !recordedPassThroughReasons.has(rewritePlan.reason)) {
          recordedPassThroughReasons.add(rewritePlan.reason);
          recordDiagnosticEvent('rewrite_skipped', {
            reason: rewritePlan.reason,
            mediaRole: rewritePlan.mediaRole
          });
        }
        if (rewritePlan && rewritePlan.action !== 'pass-through') {
          newUrl = rewritePlan.url;
          replaceResource(args, resource, newUrl);
          recordDiagnosticEvent('rewrite_planned', {
            strategy: rewritePlan.strategy,
            action: rewritePlan.action,
            mediaRole: rewritePlan.mediaRole
          });
          recordStreamCheckpoint('rewrite_planned', rewritePlan);
        }
      }

      if (rewritePlan && rewritePlan.action !== 'pass-through') {
        try {
          const isInferredAttempt = rewritePlan.action === 'inferred-probe';
          if (shouldPrefetch(newUrl) && (!isInferredAttempt || !rewritePlan.needsValidation)) {
            maybePrefetchSegments(newUrl, ORIGINAL_FETCH);
          }

          const inferredResult = isInferredAttempt && rewritePlan.needsValidation
            ? await fetchValidatedInferredCandidate(this, args, originalResource, rewritePlan)
            : null;
          const response = inferredResult
            ? inferredResult.response
            : await fetchWithRetry(this, args, true, newUrl);
          const successfulCandidate = inferredResult?.candidate || null;
          const inferredValidationSucceeded = !inferredResult || Boolean(successfulCandidate);

          if (response.ok && inferredValidationSucceeded) {
            const successfulUrl = successfulCandidate?.url || newUrl;
            if (getRequestMethod(args) === 'GET' && !getRequestSignal(args)?.aborted) qualityWatch.success(qualityToken, response.url, {
              plannedUrl: successfulUrl, strategy: rewritePlan.strategy, range: new Headers(args[1]?.headers || args[0]?.headers).get('Range')
            });
            recordDiagnosticEvent('rewrite_result', {
              outcome: 'success',
              strategy: successfulCandidate?.strategy || rewritePlan.strategy,
              mediaRole: rewritePlan.mediaRole
            });
            recordStreamCheckpoint('rewrite_succeeded', rewritePlan);
            if (isInferredAttempt) {
              recordInferredFallbackResult(
                rewritePlan.streamKey,
                true,
                rewritePlan.mediaRole,
                successfulCandidate
              );
            } else {
              recordAuthoritativeRewriteResult(rewritePlan, true);
            }
            recovery.recordRewriteSuccess(rewritePlan);
            analyzeUrl(successfulUrl, rewriteAnalyzeOptions(rewritePlan, requestObservationSequence));
            return inspectManifestResponse(response, successfulUrl);
          }

          if (rewritePlan.strategy === 'package-manifest') qualityWatch.failure(qualityToken, response.status);
          if (isInferredAttempt) {
            recordInferredFallbackResult(rewritePlan.streamKey, false, rewritePlan.mediaRole);
            const failure = inferredValidationSucceeded ? response.status : 'companion media validation';
            console.warn(`[PQI] Inferred max-quality path failed (${failure}); using the original stream.`);
          } else {
            recordAuthoritativeRewriteResult(rewritePlan, false);
            console.warn(`[PQI] Authoritative ${rewritePlan.strategy} rewrite failed (${response.status}); using the original stream.`);
          }
          recordDiagnosticEvent('rewrite_result', {
            outcome: 'failure',
            strategy: rewritePlan.strategy,
            mediaRole: rewritePlan.mediaRole,
            status: response.status || null
          });
          recordStreamCheckpoint('rewrite_failed', rewritePlan, { status: response.status || null });

          // Once a rewritten initialization has reached MediaSource, returning
          // a segment from the original rendition can mix codec/encryption
          // state and trigger Paramount's generic playback error. Preserve the
          // failed response so the player can retry/reload coherently.
          if (!canFallbackToOriginal(rewritePlan)) {
            recovery.requestRecovery(rewritePlan, response.status || 'validation-failed');
            return response;
          }

          args[0] = originalResource;
          const fallbackResponse = await fetchWithRetry(this, args, true, url);
          if (fallbackResponse.ok) {
            analyzeUrl(url, { observationSequence: requestObservationSequence });
            observeForDiscovery(url, discoveryToken, fallbackResponse.url);
            if (getRequestMethod(args) === 'GET' && !getRequestSignal(args)?.aborted) qualityWatch.success(qualityToken, fallbackResponse.url, {
              range: new Headers(args[1]?.headers || args[0]?.headers).get('Range')
            });
          }
          return fallbackResponse;

        } catch (err) {
          if (isCancelledRequest(args, err)) throw err;
          if (rewritePlan?.strategy === 'package-manifest') qualityWatch.failure(qualityToken, 'network-error');

          if (rewritePlan?.action === 'inferred-probe') {
            recordInferredFallbackResult(rewritePlan.streamKey, false, rewritePlan.mediaRole);
          } else if (rewritePlan) {
            recordAuthoritativeRewriteResult(rewritePlan, false);
          }

          if (!canFallbackToOriginal(rewritePlan)) {
            recovery.requestRecovery(rewritePlan, err?.name || 'network-error');
            throw err;
          }

          console.warn('[PQI] Network error during rewrite, reverting to the original stream.');

          args[0] = originalResource;
          const fallbackResponse = await fetchWithRetry(this, args, true, url);
          if (fallbackResponse.ok) {
            analyzeUrl(url, { observationSequence: requestObservationSequence });
            observeForDiscovery(url, discoveryToken, fallbackResponse.url);
            if (getRequestMethod(args) === 'GET' && !getRequestSignal(args)?.aborted) qualityWatch.success(qualityToken, fallbackResponse.url, {
              range: new Headers(args[1]?.headers || args[0]?.headers).get('Range')
            });
          }
          return fallbackResponse;
        }
      }

      // For untouched requests, still mirror manifest responses to the parser so
      // available quality tiers stay in sync with the player session.
      if (shouldPrefetch(url)) maybePrefetchSegments(url, ORIGINAL_FETCH);
      const isRetryable = isSegmentUrl(url) || isManifestUrl(url);
      const response = await fetchOriginal.call(this, args, url, isRetryable, discoveryToken, qualityToken);
      if (response.ok) analyzeUrl(url, { observationSequence: requestObservationSequence });
      return inspectManifestResponse(response, url);
    }

    // Default path: If no forced quality is configured, or if the request
    // didn't match any criteria for rewriting, simply perform the request
    // and observe the response for manifests.
    const isRetryable = url && (isSegmentUrl(url) || isManifestUrl(url));
    if (url && isSegmentUrl(url) && shouldPrefetch(url)) {
      maybePrefetchSegments(url, ORIGINAL_FETCH);
    }

    const response = await fetchOriginal.call(this, args, url, isRetryable, discoveryToken, qualityToken);
    if (response.ok) analyzeUrl(url, { observationSequence: requestObservationSequence });
    return inspectManifestResponse(response, url);
  };

  function restoreOriginalXhr(xhr) {
    const saved = { responseType: xhr.responseType, timeout: xhr.timeout, withCredentials: xhr.withCredentials };
    ORIGINAL_XHR_OPEN.apply(xhr, xhr._pqi_originalOpenArgs);
    for (const [key, value] of Object.entries(saved)) {
      if (xhr[key] !== value) xhr[key] = value;
    }
    for (const header of xhr._pqi_discoveryHeaders) ORIGINAL_XHR_SET_HEADER.apply(xhr, header);
    xhr._pqi_crossOriginRewrite = false;
    xhr._pqi_rewritePlan = null;
    xhr._pqi_url = xhr._pqi_originalUrl;
    xhr._pqi_plannedUrl = xhr._pqi_originalUrl;
  }

  // XHR chooses its URL at open(), but the player sets headers afterwards.
  XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
    const result = ORIGINAL_XHR_SET_HEADER.apply(this, [name, value]);
    if (this._pqi_crossOriginRewrite) {
      // Native validation succeeded, so send() has not started. Reopen before
      // sending and apply the first header again because open() clears headers.
      restoreOriginalXhr(this);
      ORIGINAL_XHR_SET_HEADER.apply(this, [name, value]);
    }
    if (String(name).toLowerCase() === 'range') this._pqi_qualityRange = String(value);
    if (this._pqi_rewritePlan?.strategy !== 'package-manifest') return result;
    this._pqi_discoveryHeaders.push([name, value]);
    if (String(name).toLowerCase() !== 'range') return result;
    restoreOriginalXhr(this);
    recordDiagnosticEvent('package_manifest_range_passthrough', {});
    return result;
  };

  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    // XMLHttpRequest instances can be reused. Do not let a prior rewrite or
    // completion suppress analysis for the next open/send cycle.
    this._pqi_rewritePlan = null;
    this._pqi_crossOriginRewrite = false;
    this._pqi_discoveryHeaders = [];
    this._pqi_qualityRange = null;
    this._pqi_originalOpenArgs = [method, url, ...rest];
    this._pqi_rewriteRecorded = false;
    this._pqi_originalUrl = null;
    this._pqi_plannedUrl = null;
    this._pqi_manifestParsed = false;
    this._pqi_observationSequence = ++observationSequence;
    this._pqi_diagnosticStartedAt = diagnosticNow();
    this._pqi_diagnosticRecorded = false;
    installManifestXhrView(this, text => {
      try {
        this._pqi_manifestParsed = true;
        const manifestUrl = this.responseURL || this._pqi_url;
        acceptPlayerManifest(text, manifestUrl);
        const selection = indexed.prepare(text, manifestUrl);
        indexed.commit(selection);
        return selection.supported && selection.text !== text ? selection.text : null;
      } catch (error) {
        console.warn('[PQI] Indexed XHR manifest left unchanged.', error?.name);
        return null;
      }
    });

    let finalUrl = url instanceof URL ? url.toString() : url;
    if (finalUrl && typeof finalUrl === 'string') {
      resetForNewContent(finalUrl);
      this._pqi_discoveryToken = discovery.capture();
      this._pqi_qualityToken = qualityWatch.capture(finalUrl, this._pqi_observationSequence);
      if (isSegmentUrl(finalUrl) || isManifestUrl(finalUrl)) {
        const originalUrl = finalUrl;
        const requestMethod = String(method).toUpperCase();
        let rewritePlan = planWithDiscovery(originalUrl, requestMethod === 'GET');
        const crossOrigin = changesOrigin(rewritePlan);
        // open(method, url, async, username, password) can carry credentials itself.
        if (crossOrigin && (rest[1] != null || rest[2] != null || !['GET', 'HEAD'].includes(requestMethod))) {
          rewritePlan = null;
        }
        reportQualityCap(rewritePlan);
        if (rewritePlan?.action === 'inferred-probe' && rewritePlan.needsValidation) {
          if (rewritePlan.mediaRole === 'initialization') {
            // XHR cannot be redirected after an asynchronous probe without
            // losing request headers. Keep both initialization and media on
            // the original representation for this stream.
            recordInferredFallbackResult(rewritePlan.streamKey, false);
          } else {
            validateInferredCandidate(rewritePlan);
          }
        } else if (rewritePlan && rewritePlan.action !== 'pass-through') {
          finalUrl = rewritePlan.url;
          this._pqi_rewritePlan = rewritePlan;
          this._pqi_crossOriginRewrite = crossOrigin;
          if (crossOrigin) {
            // A later <base> change must not redirect a restored relative URL.
            this._pqi_originalOpenArgs[1] = toUrl(originalUrl, document.baseURI)?.href || originalUrl;
          }
          recordDiagnosticEvent('rewrite_planned', {
            strategy: rewritePlan.strategy,
            action: rewritePlan.action,
            mediaRole: rewritePlan.mediaRole,
            transport: 'xhr'
          });
          recordStreamCheckpoint('rewrite_planned', rewritePlan, { transport: 'xhr' });
        }

        this._pqi_originalUrl = originalUrl;
        this._pqi_plannedUrl = finalUrl;
      }
      if (shouldPrefetch(finalUrl)) {
        maybePrefetchSegments(finalUrl, ORIGINAL_FETCH);
      }
      this._pqi_url = finalUrl;
      this._pqi_manifestParsed = false;
      this.addEventListener('readystatechange', inspectXhrManifest);
      if (!this._pqi_indexedErrorListeners) {
        this._pqi_indexedErrorListeners = true;
        this.addEventListener('error', () => indexed.observe(this._pqi_url, false, 'network-error', false, { transport: 'xhr', range: this._pqi_qualityRange }));
        this.addEventListener('timeout', () => indexed.observe(this._pqi_url, false, 'timeout', false, { transport: 'xhr', range: this._pqi_qualityRange }));
      }
      this.addEventListener('readystatechange', function () {
        if (this.readyState !== 4 || this._pqi_rewriteRecorded) return;
        this._pqi_rewriteRecorded = true;
        const succeeded = this.status >= 200 && this.status < 400;
        if (this.status) indexed.observe(this._pqi_url, succeeded, this.status, false, {
          transport: 'xhr', finalUrl: this.responseURL, range: this._pqi_qualityRange, contentRange: this.getResponseHeader('Content-Range')
        });
        if (this.status >= 200 && this.status < 300 && String(method).toUpperCase() === 'GET') qualityWatch.success(this._pqi_qualityToken, this.responseURL, {
          range: this._pqi_qualityRange, plannedUrl: this._pqi_plannedUrl, strategy: this._pqi_rewritePlan?.strategy || 'original'
        });
        if (!this._pqi_rewritePlan) {
          if (succeeded) {
            if (String(method).toUpperCase() === 'GET') observeForDiscovery(this._pqi_originalUrl, this._pqi_discoveryToken, this.responseURL);
            analyzeUrl(this._pqi_originalUrl, {
              observationSequence: this._pqi_observationSequence
            });
          }
          return;
        }
        if (this._pqi_rewritePlan.action === 'inferred-probe') {
          recordInferredFallbackResult(
            this._pqi_rewritePlan.streamKey,
            succeeded,
            this._pqi_rewritePlan.mediaRole
          );
        } else {
          recordAuthoritativeRewriteResult(this._pqi_rewritePlan, succeeded);
        }
        recordDiagnosticEvent('rewrite_result', {
          outcome: succeeded ? 'success' : 'failure',
          strategy: this._pqi_rewritePlan.strategy,
          mediaRole: this._pqi_rewritePlan.mediaRole,
          status: this.status || null,
          transport: 'xhr'
        });
        recordStreamCheckpoint(succeeded ? 'rewrite_succeeded' : 'rewrite_failed', this._pqi_rewritePlan, {
          transport: 'xhr', status: this.status || null
        });
        if (!succeeded) {
          if (this.status && this._pqi_rewritePlan.strategy === 'package-manifest') qualityWatch.failure(this._pqi_qualityToken, this.status);
          recovery.requestRecovery(this._pqi_rewritePlan, this.status || 'xhr-failed');
        }
        if (succeeded) {
          recovery.recordRewriteSuccess(this._pqi_rewritePlan);
          analyzeUrl(
            this._pqi_plannedUrl,
            rewriteAnalyzeOptions(this._pqi_rewritePlan, this._pqi_observationSequence)
          );
        }
      });
      this.addEventListener('readystatechange', function () {
        if (this.readyState !== 4 || this._pqi_diagnosticRecorded) return;
        this._pqi_diagnosticRecorded = true;
        const category = classifyMediaRequest(this._pqi_url).kind;
        if (category === 'unknown') return;
        recordRequestAttempt({
          transport: 'xhr',
          category,
          url: this._pqi_url,
          method,
          status: this.status,
          ok: this.status >= 200 && this.status < 400,
          outcome: this.status >= 200 && this.status < 400 ? 'success' : 'http-error',
          durationMs: diagnosticNow() - this._pqi_diagnosticStartedAt
        });
      });
    }
    return ORIGINAL_XHR_OPEN.apply(this, [method, finalUrl, ...rest]);
  };

  XMLHttpRequest.prototype.send = function (...args) {
    if (this._pqi_crossOriginRewrite && this.withCredentials) restoreOriginalXhr(this);
    return ORIGINAL_XHR_SEND.apply(this, args);
  };

  console.log('[PQI] Injected script active (v7.0).');
  return { stagePosition: indexed.stagePosition };
}
