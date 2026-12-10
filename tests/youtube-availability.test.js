'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { setImmediate: nextTick } = require('node:timers/promises');
const { createTestServer } = require('./helpers/server');
const { createDownloader } = require('./helpers/downloader');
const { createYouTubeLookup } = require('../scrs/backend/youtube-metadata');

const A = 'AAAAAAAAAAA', B = 'BBBBBBBBBBB', C = 'CCCCCCCCCCC', D = 'DDDDDDDDDDD';
const playlist = 'https://www.youtube.com/playlist?list=PLtest123';
const videoId = url => new URL(url.searchParams.get('url')).searchParams.get('v');
const response = (status, title) => ({ status, ok: status === 200, json: async () => ({ title }) });

async function setup(t, options = {}) {
    const h = await createTestServer(options);
    t.after(() => h.close());
    const cookie = await h.login();
    h.api = (route, method = 'GET', body) => h.request(route, { method, body, cookie });
    h.add = id => h.api('/api/mylist/alice/add', 'POST', { url: 'https://youtu.be/' + id });
    h.list = async () => (await h.api('/api/mylist/alice')).data.items;
    h.start = () => h.api('/api/local/alice/playlist-import', 'POST', { url: playlist });
    h.status = async () => (await h.api('/api/local/alice/playlist-import')).data.job;
    return h;
}

test('missing single videos are rejected before reaching the personal list or download queue', async t => {
    let status = 200;
    const h = await setup(t, { youtubeLookup: async () => response(status, 'Available song') });
    for (status of [404, 410]) {
        const result = await h.add(A);
        assert.equal(result.status, 422);
        assert.equal(result.data.code, 'YOUTUBE_UNAVAILABLE');
    }
    assert.deepEqual(await h.list(), []);
    assert.equal(h.calls.length, 0);
    assert.equal(h.cacheTools.calls.length, 0);
    status = 200;
    assert.equal((await h.add(B)).status, 200);
    assert.equal((await h.list())[0].title, 'Available song');
});

test('new videos without resolved titles are rejected instead of creating placeholder entries', async t => {
    let status;
    const h = await setup(t, { youtubeLookup: async () => {
        if (status === 'network') throw new Error('Connection reset');
        if (status === 'json') return { ok: true, status: 200, json: async () => { throw new Error('Invalid JSON'); } };
        return response(status);
    } });
    for (status of [401, 403, 429, 503, 'network', 'json']) {
        const result = await h.add(A);
        assert.equal(result.status, 422);
        assert.equal(result.data.code, 'YOUTUBE_PLACEHOLDER_TITLE');
    }
    assert.deepEqual(await h.list(), []);
});

test('an unresponsive metadata request times out without declaring the video unavailable', async () => {
    // Keep an active handle while AbortSignal.timeout's unreferenced timer runs.
    const handle = setTimeout(() => {}, 1000);
    try {
        const lookup = createYouTubeLookup({ timeoutMs: 5, fetch: (_, { signal }) => new Promise((resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }) });
        assert.deepEqual(await lookup(A), { unavailable: false, title: null });
    } finally { clearTimeout(handle); }
});

test('playlist import checks stale video titles, skips unavailable markers, and preserves playable duplicates in order', async t => {
    const downloader = createDownloader({ entries: [
        { id: A, title: 'Old title of a deleted video' }, null,
        { id: C, title: ' [dElEtEd video] ' }, { id: D, title: 'Unavailable song', availability: 'unavailable' },
        { id: B, title: 'First copy' }, { id: B, title: 'Second copy' }
    ] });
    const lookups = [];
    const h = await setup(t, { spawn: downloader.spawn, youtubeLookup: async url => {
        const id = videoId(url);
        lookups.push(id);
        return response(id === A ? 404 : 200, 'Current title');
    } });
    assert.equal((await h.start()).status, 202);
    await h.settleImport();
    const job = await h.status();
    assert.equal(job.status, 'partial');
    assert.equal(job.skipped, 4);
    assert.equal(job.saved, 2);
    assert.equal(job.processed, 6);
    assert.deepEqual((await h.list()).map(item => item.title), ['First copy', 'Second copy']);
    assert.deepEqual(lookups.sort(), [A, B]);
    assert.equal((await h.api('/api/local/alice/playlists')).data.playlists[0].count, 2);
    assert.equal(downloader.calls.length, 1, 'existence checks do not download playlist audio');
});

test('an entirely deleted playlist keeps the existing personal list and saved playlists', async t => {
    const downloader = createDownloader({ entries: [{ id: A, title: 'Gone' }] });
    const h = await setup(t, { spawn: downloader.spawn, youtubeLookup: async url => response(videoId(url) === A ? 404 : 200, 'Keep') });
    await h.add(B);
    const before = await h.list();
    await h.start();
    await h.settleImport();
    assert.equal((await h.status()).status, 'failed');
    assert.deepEqual(await h.list(), before);
    assert.deepEqual((await h.api('/api/local/alice/playlists')).data.playlists, []);
});

test('cancelling during existence checks aborts the request and preserves the previous list', async t => {
    const downloader = createDownloader({ entries: [{ id: A, title: 'Checking' }] });
    let checking = false, aborted = false;
    const h = await setup(t, { spawn: downloader.spawn, youtubeLookup: async (url, { signal }) => {
        if (videoId(url) === B) return response(200, 'Keep');
        checking = true;
        return new Promise((resolve, reject) => signal.addEventListener('abort', () => {
            aborted = true;
            reject(signal.reason);
        }, { once: true }));
    } });
    await h.add(B);
    const before = await h.list();
    const start = await h.start();
    for (let i = 0; i < 1000 && !checking; i++) await nextTick();
    assert.equal(checking, true);
    await h.api('/api/local/alice/playlist-import/' + start.data.job.id, 'DELETE');
    await h.settleImport();
    assert.equal(aborted, true);
    assert.equal((await h.status()).status, 'cancelled');
    assert.deepEqual(await h.list(), before);
});

test('old missing requests are removed server-side before players receive them, even with simultaneous polls', async t => {
    const missing = A;
    const lookups = [];
    const h = await setup(t, { youtubeLookup: async url => {
        const id = videoId(url);
        lookups.push(id);
        return response(id === missing ? 404 : 200, id);
    } });
    h.queues.set('alice', [missing, B].map(id => ({ id, media: 'https://youtu.be/' + id, username: 'viewer' })));
    const results = await Promise.all([h.request('/api/channels/alice/current'), h.request('/api/channels/alice/current')]);
    assert.ok(results.every(result => result.data.current.id === B));
    assert.equal(results[0].data.current._playbackId, results[1].data.current._playbackId);
    assert.equal(h.calls.filter(call => call.action === 'removemedia').length, 1);
    assert.equal(h.cacheTools.calls.some(call => call.command === 'yt-dlp' && call.args.at(-1).endsWith(missing)), false);
    assert.equal(lookups.filter(id => id === B).length, 1, 'polling players share the recent availability check');
});

test('missing personal entries and loop duplicates are retired before promotion without changing saved snapshots', async t => {
    const h = await setup(t, { youtubeLookup: async url => response(videoId(url) === A ? 410 : 200, 'Available') });
    h.musicLibrary.saveAndLoad('alice', { id: 'old-playlist', title: 'Saved', items: [A, A, B].map(id => ({ url: 'https://youtu.be/' + id, title: id, platform: 'youtube' })) });
    await h.api('/api/mode/alice', 'POST', { mode: 'mylist', mylistLoop: true });
    const current = (await h.request('/api/channels/alice/current')).data.current;
    assert.ok(current.media.endsWith(B));
    assert.equal(h.calls.filter(call => call.action === 'setmediatop').length, 1);
    assert.ok((await h.list()).every(item => item.url.endsWith(B)));
    assert.equal(h.musicLibrary.playlist('alice', 'old-playlist').items.length, 3);
});

test('a read-only observer does not remove a missing request', async t => {
    const h = await setup(t, { youtubeLookup: async () => response(404) });
    h.queues.set('alice', [{ id: A, media: 'https://youtu.be/' + A, username: 'viewer' }]);
    const current = (await h.request('/api/channels/alice/current?observe=1')).data.current;
    assert.equal(current.id, A);
    assert.equal(h.queues.get('alice').length, 1);
    assert.equal(h.calls.filter(call => call.action === 'removemedia').length, 0);
});

test('temporary availability lookup failures keep existing requests queued', async t => {
    const h = await setup(t, { youtubeLookup: async () => response(503) });
    h.queues.set('alice', [{ id: A, media: 'https://youtu.be/' + A, username: 'viewer' }]);
    const current = (await h.request('/api/channels/alice/current')).data.current;
    assert.equal(current.id, A);
    assert.equal(h.calls.filter(call => call.action === 'removemedia').length, 0);
});

test('a slow availability result cannot remove a request that replaced the missing head', async t => {
    let h;
    h = await setup(t, { youtubeLookup: async url => {
        if (videoId(url) === A) {
            h.queues.set('alice', [{ id: B, media: 'https://youtu.be/' + B, username: 'viewer' }]);
            return response(404);
        }
        return response(200, 'Next');
    } });
    h.queues.set('alice', [{ id: A, media: 'https://youtu.be/' + A, username: 'viewer' }]);
    const current = (await h.request('/api/channels/alice/current')).data.current;
    assert.equal(current.id, B);
    assert.equal(h.calls.filter(call => call.action === 'removemedia').length, 0);
});
