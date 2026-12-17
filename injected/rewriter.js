import { getConfig, getRepresentations } from './state.js';
import {
  classifyMediaRequest,
  getParamountPackaging,
  deriveStreamKey,
  getHlsTier,
  getVideoCodecFamily,
  mergeRuntimeTelemetry,
  selectRepresentation,
  toUrl
} from './stream-model.js';
import {
  canFallbackToOriginal,
  getInferredMaxCandidate,
  isAuthoritativePlanRejected,
  recordAuthoritativeRewriteResult,
  recordInferredFallbackResult,
  resetInferredFallbackState
} from './inferred-vod.js';

export {
  canFallbackToOriginal,
  getInferredMaxCandidate,
  recordAuthoritativeRewriteResult,
  recordInferredFallbackResult,
  resetInferredFallbackState
} from './inferred-vod.js';

function passThrough(url, reason = 'unsupported') {
  return { action: 'pass-through', url, originalUrl: url, source: null, reason };
}

function buildPlan(originalUrl, targetUrl, targetRep, strategy, source = 'manifest') {
  if (!targetUrl || targetUrl === originalUrl) return passThrough(originalUrl, 'already-target');

  const streamKey = targetRep?.streamKey || deriveStreamKey(originalUrl, targetRep?.family);
  const rejectionKey = `${streamKey || 'unknown'}|${strategy}|${targetRep?.id || targetUrl}`;
  if (isAuthoritativePlanRejected(rejectionKey)) return passThrough(originalUrl, 'rejected');

  return {
    action: 'authoritative-rewrite',
    url: targetUrl,
    originalUrl,
    target: targetRep,
    streamKey,
    strategy,
    rejectionKey,
    mediaRole: classifyMediaRequest(originalUrl).isInitialization ? 'initialization' : 'segment',
    source
  };
}

// Most ladders give each rendition its own path. Where several share one path
// (`index.m3u8?br=3000` and `?br=6000`), the query values that differ between
// them identify the rendition; any other query (tokens, telemetry) does not.
function getRenditionParams(origin, pathname, representations) {
  const samePath = getAllRepresentationVariants(representations)
    .map(rep => toUrl(rep.request?.variantUrl || rep.variantUrl))
    .filter(variant => variant && variant.origin === origin && variant.pathname === pathname);
  if (samePath.length < 2) return [];
  const keys = new Set(samePath.flatMap(variant => [...variant.searchParams.keys()]));
  return [...keys].filter(key => new Set(samePath.map(variant => variant.searchParams.get(key))).size > 1);
}

function isSamePlaylist(first, second, representations) {
  if (!first || !second || first.origin !== second.origin || first.pathname !== second.pathname) return false;
  return getRenditionParams(first.origin, first.pathname, representations)
    .every(key => first.searchParams.get(key) === second.searchParams.get(key));
}

// A playlist request for the target's own playlist keeps the player's URL,
// including any query the player refreshed since the master was read.
function rewritePlaylist(url, targetUrl, representations) {
  if (isSamePlaylist(toUrl(url), toUrl(targetUrl, url), representations)) return url;
  return mergeRuntimeTelemetry(targetUrl, url);
}

function rewriteDaiPlaylist(url, targetRep, representations) {
  const targetUrl = targetRep.request?.variantUrl || targetRep.variantUrl;
  if (!targetUrl || !classifyMediaRequest(url).isDaiPlaylist) return null;
  return rewritePlaylist(url, targetUrl, representations);
}

function rewriteTieredHls(url, targetRep, representations) {
  const targetTier = targetRep.request?.hlsTier || targetRep.hlsTier;
  const complex = targetTier && url.match(/manifest_video_(\d+)_(\d+)_([a-zA-Z0-9]+)\.(mp4|ts|m4s)/);
  if (complex) {
    return url.replace(complex[0], `manifest_video_${targetTier}_${complex[2]}_${complex[3]}.${complex[4]}`);
  }

  const simple = targetTier && url.match(/manifest_(\d+)_(\d+)\.(ts|mp4|m4s|m3u8)/);
  if (simple) {
    return url.replace(simple[0], `manifest_${targetTier}_${simple[2]}.${simple[3]}`);
  }

  // Plain HLS (no tier in its paths) switches rendition by media playlist.
  const targetVariant = targetRep.request?.variantUrl || targetRep.variantUrl;
  if (targetVariant && /\.m3u8(?:$|\?)/i.test(url)) {
    return rewritePlaylist(url, targetVariant, representations);
  }
  return null;
}

function getTemplatePath(template) {
  if (!template) return null;
  const value = String(template);
  try {
    if (/^[a-z][a-z\d+.-]*:\/\//i.test(value)) return new URL(value).pathname;
  } catch {
    // Fall back to treating malformed or relative templates as path text.
  }
  return value.split(/[?#]/, 1)[0];
}

function materializeTemplate(template, targetRep, segmentNumber) {
  const templatePath = getTemplatePath(template);
  if (!templatePath) return null;
  return templatePath
    .replace(/\$Number(?:%0\d+d)?\$/g, segmentNumber)
    .replace(/\$RepresentationID\$/g, targetRep.rawId || targetRep.request?.rawId || targetRep.id)
    .replace(/\$Bandwidth\$/g, targetRep.bandwidth || targetRep.dashTier || targetRep.request?.dashTier || '');
}

function getRepresentationVariants(representation) {
  return representation?.variants?.length ? representation.variants : [representation];
}

function getAllRepresentationVariants(representations) {
  return representations.flatMap(getRepresentationVariants).filter(Boolean);
}

function matchTemplate(urlPath, template) {
  const templatePath = getTemplatePath(template);
  if (!templatePath) return null;
  let pattern = templatePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  pattern = pattern
    .replace(/\\\$Number(?:%0\d+d)?\\\$/g, '(\\d+)')
    .replace(/\\\$RepresentationID\\\$/g, '[^/]+')
    .replace(/\\\$Bandwidth\\\$/g, '\\d+');
  return urlPath.match(new RegExp(`${pattern}$`));
}

function representationMatchesRequest(url, representation, representations = []) {
  const requestUrl = classifyMediaRequest(url).url;
  if (!requestUrl || !representation) return false;
  const urlPath = requestUrl.pathname;
  const directory = urlPath.split('/').filter(Boolean).at(-2) || null;
  const pathId = representation.request?.pathId || representation.pathId;
  if (pathId && directory === pathId) return true;

  const requestHlsTier = getHlsTier(requestUrl);
  const representationHlsTier = String(representation.request?.hlsTier || representation.hlsTier || '');
  if (requestHlsTier && representationHlsTier && requestHlsTier === representationHlsTier) return true;

  const variantUrl = representation.request?.variantUrl || representation.variantUrl;
  if (variantUrl && isSamePlaylist(toUrl(variantUrl, requestUrl), requestUrl, representations)) return true;

  return [
    representation.request?.initialization || representation.initialization,
    representation.request?.template || representation.template
  ].some(template => Boolean(matchTemplate(urlPath, template)));
}

function getParamountVodIdentity(value) {
  const path = getTemplatePath(value);
  if (!path) return null;

  for (const encodedSegment of path.split('/').filter(Boolean).reverse()) {
    let segment = encodedSegment;
    try {
      segment = decodeURIComponent(encodedSegment);
    } catch {
      // A malformed escape should not prevent checking the raw path segment.
    }
    const modernMatch = segment.match(/^(.+)_c\d+_\d{3,4}p_([^/_]+)_\d{2,6}$/i);
    if (modernMatch) return `${modernMatch[1]}|${modernMatch[2]}`;

    // Older catalog entries (including early NCIS seasons) use
    // TITLE_ASSETID_BITRATETIER without codec or height markers.
    const legacyMatch = segment.match(/^(.+)_([^/_]+)_\d{2,6}$/);
    if (legacyMatch) return `${legacyMatch[1]}|${legacyMatch[2]}`;
  }
  return null;
}

function getRepresentationVodIdentity(representation) {
  return [
    representation?.request?.pathId,
    representation?.pathId,
    representation?.request?.baseUrl,
    representation?.baseUrl,
    representation?.request?.initialization,
    representation?.initialization,
    representation?.request?.template,
    representation?.template
  ].map(getParamountVodIdentity).find(Boolean) || null;
}

function resolveParamountVodTarget(request, selectedVariants) {
  const hostname = request.url?.hostname.toLowerCase();
  const isParamountVodHost = hostname === 'vod.pplus.paramount.tech' ||
    hostname === 'vod-gcs-cedexis.cbsaavideo.com';
  if (request.isLive || !isParamountVodHost ||
      !request.url.pathname.includes('_cenc_precon_dash/')) return null;

  const requestIdentity = getParamountVodIdentity(request.url.pathname);
  if (!requestIdentity) return null;
  return selectedVariants.find(rep => getRepresentationVodIdentity(rep) === requestIdentity) || null;
}

function getCodecFamily(representation) {
  const codecs = representation?.codecs || representation?.request?.codecs;
  return codecs ? getVideoCodecFamily(codecs) : null;
}

// Rewritten media is appended to the player's existing decoder, which only
// accepts the codec it was opened with. A selection in another codec (such as
// a 2160p HEVC row over an AVC stream) falls back to the highest rendition at
// or below it in the request's codec instead.
function getSameCodecVariants(selectedRepresentation, representations, codecFamily) {
  const sameCodec = rep => getCodecFamily(rep) === codecFamily;
  const selectedVariants = getRepresentationVariants(selectedRepresentation).filter(sameCodec);
  if (selectedVariants.length) return selectedVariants;
  const ceiling = selectedRepresentation.height || Infinity;
  const substitute = representations.find(rep => (rep.height || 0) <= ceiling &&
    getRepresentationVariants(rep).some(sameCodec));
  return substitute ? getRepresentationVariants(substitute).filter(sameCodec) : [];
}

function resolveCompatibleTarget(url, selectedRepresentation, representations) {
  if (!selectedRepresentation) return null;
  const allVariants = getAllRepresentationVariants(representations);
  const matchingSources = allVariants.filter(rep => representationMatchesRequest(url, rep, representations));
  const matchingCompatibilityKeys = new Set(
    matchingSources.map(rep => rep.compatibilityKey).filter(Boolean)
  );
  // A tier/path reused by multiple codec families is still ambiguous. Only
  // select a source family when every matching descriptor agrees.
  const source = matchingCompatibilityKeys.size <= 1 ? matchingSources[0] : null;
  const sourceCodec = getCodecFamily(source);
  const ladderCodecs = new Set(allVariants.map(getCodecFamily).filter(Boolean));
  // Without a recognized source, a mixed-codec ladder gives no safe way to
  // know which decoder the player opened.
  if (!sourceCodec && ladderCodecs.size > 1) return null;
  const selectedVariants = sourceCodec
    ? getSameCodecVariants(selectedRepresentation, representations, sourceCodec)
    : getRepresentationVariants(selectedRepresentation);
  if (!selectedVariants.length) return null;

  if (source?.compatibilityKey) {
    const exactCompatibleTarget = selectedVariants.find(rep => rep.compatibilityKey === source.compatibilityKey);
    // Variants are ranked best first. A request already on a rendition that
    // ranks equal to the best one (the same stream on a backup server) stays
    // where the player put it, so server failover keeps working.
    if (exactCompatibleTarget && selectedVariants.includes(source) &&
        Boolean(source.width) === Boolean(exactCompatibleTarget.width) &&
        (source.bandwidth || 0) >= (exactCompatibleTarget.bandwidth || 0)) return source;
    if (exactCompatibleTarget) return exactCompatibleTarget;
  }

  const request = classifyMediaRequest(url);
  // Some Paramount VOD MPDs split one title's video ladder across periods, so
  // the currently requested directory may not be present in the parsed ladder.
  // The directory still carries a stable title prefix and asset ID. Matching
  // both lets us use an authoritative selected path without weakening the
  // compatibility rules for live streams, ads, previews, or unrelated titles.
  const vodTarget = resolveParamountVodTarget(request, selectedVariants);
  if (vodTarget) return vodTarget;

  const compatibilityKeys = new Set(allVariants.map(rep => rep.compatibilityKey).filter(Boolean));
  // Once a manifest provides compatibility metadata, an unmatched request is
  // not safe to guess. This prevents unrelated MP4s and auxiliary media from
  // inheriting the active video's representation directory.
  if (!source && compatibilityKeys.size > 0) return null;
  if (compatibilityKeys.size > 1) return null;
  return selectedVariants[0] || selectedRepresentation;
}

export function retryRewriteUrl(url, targetRep) {
  const representations = getRepresentations();
  if (!targetRep) return url;

  const [urlPath, query] = url.split('?');
  for (const rep of getAllRepresentationVariants(representations)) {
    const templates = [
      {
        source: rep.request?.initialization || rep.initialization,
        target: targetRep.request?.initialization || targetRep.initialization
      },
      {
        source: rep.request?.template || rep.template,
        target: targetRep.request?.template || targetRep.template
      }
    ];

    for (const { source: template, target: targetTemplate } of templates) {
      if (!template || !targetTemplate) continue;

      const match = matchTemplate(urlPath, template);
      if (!match) continue;

      const segmentNumber = match[1] || urlPath.match(/(?:seg_|segment_)(\d+)/)?.[1] || '';
      const suffix = materializeTemplate(targetTemplate, targetRep, segmentNumber);
      return urlPath.slice(0, match.index) + suffix + (query ? `?${query}` : '');
    }
  }
  return url;
}

// The SegmentTemplate rendition a DASH request belongs to, and the URL of that
// rendition's initialization segment. A media request must match the
// rendition's own materialized path, so a shared `$RepresentationID$` template
// resolves to the rendition named in the URL rather than to the first one.
export function getTemplateRendition(url, representations = getRepresentations()) {
  if (typeof url !== 'string') return null;
  const [urlPath, query] = url.split('?');
  for (const rep of getAllRepresentationVariants(representations)) {
    const template = rep.request?.template || rep.template;
    const initialization = rep.request?.initialization || rep.initialization;
    if (!template || !initialization) continue;
    const initPath = materializeTemplate(initialization, rep, '');
    let matched = null;
    let role = null;
    if (initPath && urlPath.endsWith(initPath)) {
      matched = initPath;
      role = 'initialization';
    } else {
      const match = matchTemplate(urlPath, template);
      const mediaPath = match && materializeTemplate(template, rep, match[1] || '');
      if (!mediaPath || !urlPath.endsWith(mediaPath)) continue;
      matched = mediaPath;
      role = 'media';
    }
    const prefix = urlPath.slice(0, urlPath.length - matched.length);
    // A relative template matches whole path segments only: `1/init.mp4` is
    // not the end of `.../11/init.mp4`.
    if (prefix && !prefix.endsWith('/') && !matched.startsWith('/')) continue;
    const initializationPath = prefix + initPath;
    return {
      representation: rep,
      role,
      initializationPath,
      initializationUrl: initializationPath + (query ? `?${query}` : '')
    };
  }
  return null;
}

function rewriteDash(url, targetRep) {
  const templated = retryRewriteUrl(url, targetRep);
  if (templated !== url) return templated;

  const targetRawId = targetRep.request?.rawId || targetRep.rawId;
  const liveId = url.match(/manifest_video_(\d+)_/);
  if (liveId && targetRawId && /^\d+$/.test(targetRawId)) {
    return url.replace(`manifest_video_${liveId[1]}_`, `manifest_video_${targetRawId}_`);
  }

  const targetPath = targetRep.request?.pathId || targetRep.pathId;
  const requestUrl = classifyMediaRequest(url).url;
  const pathParts = requestUrl?.pathname.split('/').filter(Boolean) || [];
  const currentDirectory = pathParts.length > 1 ? pathParts[pathParts.length - 2] : null;
  if (targetPath && currentDirectory && targetPath !== currentDirectory) {
    return url.replace(`/${currentDirectory}/`, `/${targetPath}/`);
  }

  const resolution = url.match(/_(\d{3,4})p_/i);
  const targetTier = targetRep.request?.dashTier || targetRep.dashTier;
  if (resolution && targetRep.height) {
    let rewritten = url.replace(`_${resolution[1]}p_`, `_${targetRep.height}p_`);
    const tier = rewritten.match(/_(\d{3,5})\/(?:seg_|init)/i);
    if (tier && targetTier) rewritten = rewritten.replace(`_${tier[1]}/`, `_${targetTier}/`);
    return rewritten;
  }

  const tier = url.match(/_(\d{3,5})\/(seg_\d+\.m4s)/i);
  return tier && targetTier ? url.replace(`_${tier[1]}/${tier[2]}`, `_${targetTier}/${tier[2]}`) : null;
}

export function planRequest(url, options = {}) {
  const config = options.config || getConfig();
  const representations = options.representations || getRepresentations();
  if (!url || (!config.forceMax && !config.forcedId && !config.forcedHeight)) return passThrough(url, 'disabled');

  const request = classifyMediaRequest(url);
  if (request.excluded || request.kind === 'unknown') return passThrough(url, 'excluded');
  // The player must use the selected file's own initialization and byte index.
  if (getParamountPackaging(url) === 'single-file') return passThrough(url, 'single-file-manifest-selection');
  const canUseInferredFallback = config.forceMax && !config.forcedId && !config.forcedHeight &&
    options.allowInference !== false && request.kind === 'segment';

  const selectedRep = selectRepresentation(representations, config);
  if (!selectedRep) {
    if (canUseInferredFallback) return getInferredMaxCandidate(url, { config }) || passThrough(url, 'no-representation');
    return passThrough(url, 'no-representation');
  }

  const targetRep = resolveCompatibleTarget(url, selectedRep, representations);
  if (!targetRep) {
    const incompatiblePlan = passThrough(url, 'no-compatible-representation');
    // Some Paramount DAI manifests expose the quality ladder but omit enough
    // request metadata that the active source representation cannot be mapped
    // to a codec/period variant. The pre-week implementation still handled
    // these VOD paths by rewriting their representation directory. Preserve
    // the codec-safe default for generic streams, but let Force Max use the
    // validated c20/c23 Paramount fallback when this exact mapping is missing.
    if (canUseInferredFallback) {
      return getInferredMaxCandidate(url, { allowWithRepresentations: true, config }) || incompatiblePlan;
    }
    return incompatiblePlan;
  }

  const family = targetRep.family || targetRep.request?.family ||
    (targetRep.daiId ? 'google-dai-hls' : targetRep.hlsTier ? 'tiered-hls' : 'dash');

  // A DASH MPD describes the authoritative live/VOD ladder and must reach the
  // player unchanged. Only its initialization and media requests are eligible
  // for representation rewriting.
  if (family === 'dash' && request.kind === 'manifest') {
    return passThrough(url, 'dash-manifest-authoritative');
  }

  let targetUrl = null;
  let strategy = family;

  if (family === 'google-dai-hls') targetUrl = rewriteDaiPlaylist(url, targetRep, representations);
  else if (family === 'tiered-hls' || family === 'hls') targetUrl = rewriteTieredHls(url, targetRep, representations);
  else if (family === 'dash') targetUrl = rewriteDash(url, targetRep);

  const authoritativePlan = targetUrl
    ? buildPlan(url, targetUrl, targetRep, strategy)
    : passThrough(url, 'unrecognized-family-request');
  const targetCodec = getCodecFamily(targetRep);
  if (targetUrl && targetCodec && selectedRep.height > targetRep.height &&
      !getRepresentationVariants(selectedRep).some(rep => getCodecFamily(rep) === targetCodec)) {
    authoritativePlan.qualityCap = {
      streamKey: targetRep.streamKey || null,
      requestedHeight: selectedRep.height,
      playingHeight: targetRep.height
    };
  }

  if (authoritativePlan.action !== 'pass-through') return authoritativePlan;

  // A nonempty manifest is not necessarily usable: malformed request
  // descriptors and a previously rejected authoritative rewrite should still
  // be able to use the verified Paramount VOD fallback in Force Max mode.
  if (canUseInferredFallback &&
      ['rejected', 'unrecognized-family-request'].includes(authoritativePlan.reason)) {
    return getInferredMaxCandidate(url, { allowWithRepresentations: true, config }) || authoritativePlan;
  }

  return authoritativePlan;
}

export function maybeRewriteUrl(url) {
  const plan = planRequest(url, { allowInference: false });
  return plan.action === 'authoritative-rewrite' ? plan.url : url;
}

export function resolveTargetRepresentation() {
  return selectRepresentation(getRepresentations(), getConfig());
}
