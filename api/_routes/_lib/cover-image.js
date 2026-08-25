const dns = require('node:dns').promises;
const net = require('node:net');
const { safeUrl } = require('./utils');

const cache = new Map();
const CACHE_MS = 60 * 60 * 1000;
const FAILURE_CACHE_MS = 10 * 60 * 1000;
const MAX_HTML_BYTES = 1_500_000;
const MAX_IMAGE_PROBE_BYTES = 96 * 1024;
const BROWSER_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36';

function privateIpv4(address) {
  const parts = String(address).split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const [a, b, c] = parts;
  return a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && [0, 2].includes(c)) ||
    (a === 198 && [18, 19].includes(b)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113);
}

function privateAddress(address) {
  const value = String(address || '').toLowerCase().split('%')[0];
  const version = net.isIP(value);
  if (version === 4) return privateIpv4(value);
  if (version !== 6) return true;
  if (value === '::' || value === '::1' || value.startsWith('fc') || value.startsWith('fd') || value.startsWith('ff')) return true;
  if (/^fe[89ab]/.test(value)) return true;
  if (value.startsWith('2001:db8:')) return true;
  if (value.startsWith('::ffff:')) return privateIpv4(value.slice(7));
  return false;
}

async function assertPublicUrl(rawUrl) {
  const normalized = safeUrl(rawUrl);
  if (!normalized) {
    const error = new Error('Link nguồn không hợp lệ.');
    error.status = 400;
    throw error;
  }

  const parsed = new URL(normalized);
  const host = parsed.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.local')) {
    const error = new Error('Không thể đọc địa chỉ nội bộ.');
    error.status = 400;
    throw error;
  }

  if (net.isIP(host)) {
    if (privateAddress(host)) {
      const error = new Error('Không thể đọc địa chỉ nội bộ.');
      error.status = 400;
      throw error;
    }
    return parsed.toString();
  }

  let addresses;
  try {
    addresses = await dns.lookup(host, { all: true, verbatim: true });
  } catch {
    const error = new Error('Không phân giải được địa chỉ website nguồn.');
    error.status = 422;
    throw error;
  }
  if (!addresses.length || addresses.some((item) => privateAddress(item.address))) {
    const error = new Error('Không thể đọc địa chỉ nội bộ.');
    error.status = 400;
    throw error;
  }

  return parsed.toString();
}

async function responseText(response) {
  if (!response.body?.getReader) return (await response.text()).slice(0, MAX_HTML_BYTES);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let received = 0;
  let output = '';

  while (received < MAX_HTML_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    output += decoder.decode(value, { stream: true });
  }
  output += decoder.decode();
  if (received >= MAX_HTML_BYTES) await reader.cancel().catch(() => {});
  return output.slice(0, MAX_HTML_BYTES);
}

async function fetchPublicHtml(rawUrl) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 7000);
  let current = rawUrl;

  try {
    for (let redirect = 0; redirect <= 3; redirect += 1) {
      current = await assertPublicUrl(current);
      const response = await fetch(current, {
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.2',
          'Accept-Language': 'vi,en;q=0.8',
          'User-Agent': BROWSER_USER_AGENT,
        },
      });

      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location');
        if (!location) break;
        current = new URL(location, current).toString();
        continue;
      }
      if (!response.ok) {
        const error = new Error(`Website nguồn trả về HTTP ${response.status}.`);
        error.status = 422;
        throw error;
      }

      const contentType = String(response.headers.get('content-type') || '').toLowerCase();
      if (contentType && !contentType.includes('text/html') && !contentType.includes('application/xhtml')) {
        const error = new Error('Link nguồn không phải một trang HTML.');
        error.status = 422;
        throw error;
      }
      return { html: await responseText(response), pageUrl: response.url || current };
    }
  } catch (error) {
    if (error.name === 'AbortError') {
      const timeoutError = new Error('Website nguồn phản hồi quá chậm.');
      timeoutError.status = 504;
      throw timeoutError;
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }

  const error = new Error('Website nguồn chuyển hướng quá nhiều lần.');
  error.status = 422;
  throw error;
}

function decodeEntities(value) {
  return String(value || '')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(Number.parseInt(code, 16)))
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)));
}

function tagAttributes(tag) {
  const result = {};
  const pattern = /([:\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g;
  let match;
  while ((match = pattern.exec(tag))) result[match[1].toLowerCase()] = decodeEntities(match[2] ?? match[3] ?? match[4]);
  return result;
}

function absoluteImageUrl(value, pageUrl) {
  const cleaned = decodeEntities(value).trim();
  if (!cleaned || cleaned.startsWith('data:')) return '';
  try {
    const parsed = new URL(cleaned, pageUrl);
    if (!['http:', 'https:'].includes(parsed.protocol)) return '';
    const host = parsed.hostname.toLowerCase();
    if (host === 'localhost' || host.endsWith('.local') || (net.isIP(host) && privateAddress(host))) return '';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return '';
  }
}

function jsonLdImages(value, output = []) {
  if (!value || output.length >= 10) return output;
  if (Array.isArray(value)) {
    value.forEach((item) => jsonLdImages(item, output));
    return output;
  }
  if (typeof value !== 'object') return output;
  if (typeof value.image === 'string') output.push(value.image);
  else if (Array.isArray(value.image)) value.image.forEach((item) => typeof item === 'string' && output.push(item));
  else if (value.image && typeof value.image.url === 'string') output.push(value.image.url);
  Object.values(value).forEach((item) => jsonLdImages(item, output));
  return output;
}

function coverCandidates(html) {
  const priority = [];
  const favored = [];
  const secondary = [];

  for (const match of html.matchAll(/<meta\b[^>]*>/gi)) {
    const attrs = tagAttributes(match[0]);
    const key = String(attrs.property || attrs.name || attrs.itemprop || '').toLowerCase();
    const value = attrs.content || '';
    if (['og:image:secure_url', 'og:image:url', 'og:image', 'twitter:image', 'twitter:image:src'].includes(key)) priority.push(value);
    else if (key === 'image') secondary.push(value);
  }

  for (const match of html.matchAll(/<link\b[^>]*>/gi)) {
    const attrs = tagAttributes(match[0]);
    if (String(attrs.rel || '').toLowerCase().split(/\s+/).includes('image_src')) favored.push(attrs.href || '');
  }

  for (const match of html.matchAll(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try { favored.push(...jsonLdImages(JSON.parse(match[1]))); } catch { /* JSON-LD lỗi không chặn ảnh khác */ }
  }

  for (const match of html.matchAll(/<img\b[^>]*>/gi)) {
    const attrs = tagAttributes(match[0]);
    const srcset = attrs['data-srcset'] || attrs.srcset || '';
    const srcsetValue = srcset.split(',').map((item) => item.trim().split(/\s+/)[0]).filter(Boolean).pop() || '';
    const value = attrs['data-original'] || attrs['data-orig-file'] || attrs['data-lazy-src'] || attrs['data-src'] || srcsetValue || attrs.src || '';
    const hint = `${value} ${attrs.alt || ''} ${attrs.class || ''}`.toLowerCase();
    if (!value || /logo|avatar|icon|sprite|tracking|pixel|emoji/.test(hint)) continue;
    const width = Number(attrs.width || 0); const height = Number(attrs.height || 0);
    if ((width && width < 80) || (height && height < 80)) continue;
    if (/cover|book|poster|novel|thumbnail|wp-post-image|entry-content|post-content/.test(hint)) favored.push(value);
    else secondary.push(value);
  }

  const scriptImagePattern = /["'](?:cover|coverUrl|cover_url|bookCover|book_cover|bookImg|book_img|imageUrl|image_url|picUrl|pic_url|thumbnailUrl|thumbnail_url|thumbUrl|thumb_url|thumbUri|thumb_uri)["']\s*:\s*["']([^"']+)["']/gi;
  for (const match of html.matchAll(scriptImagePattern)) {
    favored.push(match[1].replace(/\\u002F/gi, '/').replace(/\\\//g, '/'));
  }

  const coverStylePattern = /(?:cover|poster|book)[^{}]{0,160}url\(\s*["']?([^"')]+\.(?:avif|webp|png|jpe?g)(?:\?[^"')]*)?)/gi;
  for (const match of html.matchAll(coverStylePattern)) favored.push(match[1]);

  return [...priority, ...favored, ...secondary];
}

function youtubeVideoId(rawUrl) {
  const normalized = safeUrl(rawUrl);
  if (!normalized) return '';
  const parsed = new URL(normalized);
  const host = parsed.hostname.toLowerCase().replace(/^www\.|^m\./, '');
  let candidate = '';
  if (host === 'youtu.be') candidate = parsed.pathname.split('/').filter(Boolean)[0] || '';
  else if (host === 'youtube.com' || host.endsWith('.youtube.com') || host === 'youtube-nocookie.com') {
    candidate = parsed.searchParams.get('v') || '';
    if (!candidate) {
      const parts = parsed.pathname.split('/').filter(Boolean);
      if (['shorts', 'embed', 'live'].includes(parts[0])) candidate = parts[1] || '';
    }
  }
  return /^[\w-]{11}$/.test(candidate) ? candidate : '';
}

function isYoutubeUrl(rawUrl) {
  const normalized = safeUrl(rawUrl);
  if (!normalized) return false;
  const host = new URL(normalized).hostname.toLowerCase().replace(/^www\.|^m\./, '');
  return host === 'youtu.be' || host === 'youtube.com' || host.endsWith('.youtube.com') || host === 'youtube-nocookie.com';
}

function youtubeVideoIds(html) {
  const ids = [];
  const add = (value) => {
    if (/^[\w-]{11}$/.test(value) && !ids.includes(value)) ids.push(value);
  };
  for (const match of String(html || '').matchAll(/(?:\\?"videoId\\?"|videoId)\s*:\s*\\?"([\w-]{11})\\?"/g)) {
    add(match[1]);
    if (ids.length >= 5) break;
  }
  return ids;
}

function youtubeThumbnailUrl(videoId) {
  return /^[\w-]{11}$/.test(String(videoId || ''))
    ? `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`
    : '';
}

function imageSignature(buffer, contentType = '') {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return '';
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpeg';
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  const head = buffer.subarray(0, 12).toString('ascii');
  if (head.startsWith('GIF87a') || head.startsWith('GIF89a')) return 'gif';
  if (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') return 'webp';
  if (head.startsWith('BM')) return 'bmp';
  if (buffer.subarray(4, 8).toString('ascii') === 'ftyp' && /avif|avis/i.test(buffer.subarray(8, 24).toString('ascii'))) return 'avif';
  const text = buffer.subarray(0, Math.min(buffer.length, 2048)).toString('utf8').trimStart();
  if (String(contentType).includes('svg') && /^(?:<\?xml[^>]*>\s*)?<svg\b/i.test(text)) return 'svg';
  return '';
}

async function readImageProbe(response) {
  if (!response.body?.getReader) {
    const buffer = Buffer.from(await response.arrayBuffer());
    return buffer.subarray(0, MAX_IMAGE_PROBE_BYTES);
  }
  const reader = response.body.getReader();
  const chunks = [];
  let received = 0;
  while (received < MAX_IMAGE_PROBE_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunk = Buffer.from(value);
    chunks.push(chunk); received += chunk.length;
  }
  if (received >= MAX_IMAGE_PROBE_BYTES) await reader.cancel().catch(() => {});
  return Buffer.concat(chunks, received).subarray(0, MAX_IMAGE_PROBE_BYTES);
}

async function validateImageUrl(rawUrl, referer = '') {
  const normalized = safeUrl(rawUrl);
  if (!normalized) return { valid: false, reason: 'Đường dẫn ảnh không hợp lệ.' };
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5500);
  let current = normalized;

  try {
    for (let redirect = 0; redirect <= 3; redirect += 1) {
      current = await assertPublicUrl(current);
      const headers = {
        Accept: 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
        Range: `bytes=0-${MAX_IMAGE_PROBE_BYTES - 1}`,
        'User-Agent': BROWSER_USER_AGENT,
      };
      const safeReferer = safeUrl(referer);
      if (safeReferer) headers.Referer = safeReferer;
      const response = await fetch(current, { redirect: 'manual', signal: controller.signal, headers });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location');
        if (!location) return { valid: false, status: response.status, reason: 'Ảnh chuyển hướng nhưng thiếu địa chỉ đích.' };
        current = new URL(location, current).toString();
        continue;
      }
      if (!response.ok && response.status !== 206) {
        return { valid: false, status: response.status, reason: `Ảnh trả về HTTP ${response.status}.` };
      }
      const contentType = String(response.headers.get('content-type') || '').toLowerCase().split(';')[0];
      const probe = await readImageProbe(response);
      const format = imageSignature(probe, contentType);
      if (!contentType.startsWith('image/') || !format || probe.length < 512) {
        return { valid: false, status: response.status, contentType, reason: 'Đường dẫn không trả về một tệp ảnh hợp lệ.' };
      }
      return { valid: true, status: response.status, contentType, format, imageUrl: response.url || current };
    }
    return { valid: false, reason: 'Ảnh chuyển hướng quá nhiều lần.' };
  } catch (error) {
    return {
      valid: false,
      reason: error.name === 'AbortError' ? 'Ảnh phản hồi quá chậm.' : error.message || 'Không tải thử được ảnh.',
    };
  } finally {
    clearTimeout(timeout);
  }
}

async function firstValidCandidate(candidates, pageUrl) {
  const unique = [...new Set(candidates.map((candidate) => absoluteImageUrl(candidate, pageUrl)).filter(Boolean))].slice(0, 6);
  const deadline = Date.now() + 9000;
  let lastValidation = null;
  for (const candidate of unique) {
    if (Date.now() >= deadline) break;
    const validation = await validateImageUrl(candidate, pageUrl);
    if (validation.valid) return { imageUrl: candidate, validation };
    lastValidation = validation;
  }
  return { imageUrl: '', validation: lastValidation, candidateCount: unique.length };
}

async function discoverYoutubeCover(rawUrl) {
  const normalized = safeUrl(rawUrl);
  if (!normalized || !isYoutubeUrl(normalized)) {
    return { found: false, provider: 'youtube', reason: 'Link YouTube không hợp lệ.' };
  }
  const directId = youtubeVideoId(normalized);
  if (directId) {
    const imageUrl = youtubeThumbnailUrl(directId);
    const validation = await validateImageUrl(imageUrl, normalized);
    return validation.valid
      ? { found: true, imageUrl, provider: 'youtube', validation, videoId: directId }
      : { found: false, provider: 'youtube', reason: validation.reason, validation };
  }

  try {
    const { html, pageUrl } = await fetchPublicHtml(normalized);
    const videoThumbnails = youtubeVideoIds(html).map(youtubeThumbnailUrl);
    const discovered = await firstValidCandidate([...videoThumbnails, ...coverCandidates(html)], pageUrl);
    return discovered.imageUrl
      ? { found: true, imageUrl: discovered.imageUrl, provider: 'youtube', validation: discovered.validation }
      : { found: false, provider: 'youtube', reason: discovered.validation?.reason || 'Playlist chưa cung cấp thumbnail có thể dùng.', validation: discovered.validation };
  } catch (error) {
    return { found: false, provider: 'youtube', reason: error.message || 'Không đọc được thumbnail YouTube.' };
  }
}

async function discoverSourceCover(rawUrl) {
  const key = safeUrl(rawUrl);
  if (!key) return { found: false, provider: 'source', reason: 'Link nguồn không hợp lệ.' };
  const cacheKey = `source:${key}`;
  const cached = cache.get(cacheKey);
  const cacheAge = cached ? Date.now() - cached.savedAt : Infinity;
  if (cached && cacheAge < (cached.value.found ? CACHE_MS : FAILURE_CACHE_MS)) return cached.value;

  try {
    if (isYoutubeUrl(key)) {
      const result = await discoverYoutubeCover(key);
      cache.set(cacheKey, { value: result, savedAt: Date.now() });
      return result;
    }
    const { html, pageUrl } = await fetchPublicHtml(key);
    const discovered = await firstValidCandidate(coverCandidates(html), pageUrl);
    const result = discovered.imageUrl
      ? { found: true, imageUrl: discovered.imageUrl, provider: 'source', validation: discovered.validation }
      : { found: false, provider: 'source', reason: discovered.validation?.reason || 'Trang nguồn chưa cung cấp ảnh bìa hợp lệ.', validation: discovered.validation };
    cache.set(cacheKey, { value: result, savedAt: Date.now() });
    return result;
  } catch (error) {
    const result = { found: false, provider: 'source', reason: error.message || 'Không đọc được website nguồn.' };
    cache.set(cacheKey, { value: result, savedAt: Date.now() });
    return result;
  }
}

async function discoverStoryCover({ sourceUrl = '', youtubeUrl = '' } = {}) {
  const attempts = [];
  const youtube = safeUrl(youtubeUrl);
  const source = safeUrl(sourceUrl);
  if (youtube) {
    const result = await discoverYoutubeCover(youtube);
    attempts.push(result);
    if (result.found) return { ...result, attempts };
  }
  if (source) {
    const result = await discoverSourceCover(source);
    attempts.push(result);
    if (result.found) return { ...result, attempts };
  }
  return {
    found: false,
    provider: youtube ? 'youtube' : 'source',
    reason: attempts.map((item) => item.reason).filter(Boolean).join(' · ') || 'Truyện chưa có link để tìm ảnh bìa.',
    attempts,
  };
}

async function discoverCoverImage(rawUrl) {
  const result = await discoverSourceCover(rawUrl);
  return result.imageUrl || '';
}

module.exports = {
  privateAddress,
  assertPublicUrl,
  coverCandidates,
  absoluteImageUrl,
  youtubeVideoId,
  youtubeVideoIds,
  youtubeThumbnailUrl,
  imageSignature,
  validateImageUrl,
  discoverYoutubeCover,
  discoverStoryCover,
  discoverCoverImage,
};
