'use strict';

function placeholderYouTubeVideoId(title) {
    return String(title || '').trim().match(/^YouTube\s+video\s*\(\s*([A-Za-z0-9_-]{11})\s*\)$/i)?.[1] || null;
}

// oEmbed is a lightweight existence check, not a playback/embedding check.
// Authentication errors, rate limits and outages leave availability unknown;
// the downloader can still play those videos or report its own precise error.
function createYouTubeLookup({ fetch: fetchVideo = globalThis.fetch, timeoutMs = 5000 } = {}) {
    return async function lookupVideo(videoId, { signal } = {}) {
        try {
            const timeout = AbortSignal.timeout(timeoutMs);
            const response = await fetchVideo(
                `https://www.youtube.com/oembed?url=${encodeURIComponent('https://www.youtube.com/watch?v=' + videoId)}&format=json`,
                { signal: signal ? AbortSignal.any([signal, timeout]) : timeout }
            );
            if (!response.ok) {
                try { await response.body?.cancel(); } catch {}
                return { unavailable: response.status === 404 || response.status === 410, title: null };
            }
            const data = await response.json();
            return { unavailable: false, title: typeof data.title === 'string' ? data.title : null };
        } catch {}
        return { unavailable: false, title: null };
    };
}

module.exports = { createYouTubeLookup, placeholderYouTubeVideoId };
