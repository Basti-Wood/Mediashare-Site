'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createTestServer } = require('./helpers/server');
const { createDownloader } = require('./helpers/downloader');
const A = 'AAAAAAAAAAA', B = 'BBBBBBBBBBB', C = 'CCCCCCCCCCC', D = 'DDDDDDDDDDD';
const personal = (id, title) => ({ url: 'https://youtu.be/' + id, title, platform: 'youtube' });
const viewer = (id, title) => ({ id, media: 'https://youtu.be/' + id, song_name: title, username: 'viewer' });

async function setup(t, options = {}) {
    const h = await createTestServer(options);
    t.after(() => h.close());
    const cookie = await h.login();
    h.api = (route, method = 'GET', body) => h.request(route, { method, body, cookie });
    return h;
}

test('reading My List ejects old placeholder titles and duplicates while keeping real titles in order', async t => {
    const h = await setup(t);
    h.musicLibrary.setQueue('alice', [personal(A, `YouTube video (${A})`), personal(B, 'Real song'),
        personal(A, `YouTube video (${A})`), personal(C, ` youtube VIDEO ( ${C} ) `),
        personal(D, `How a YouTube video (${D}) works`)]);
    const list = (await h.api('/api/mylist/alice')).data.items;
    assert.deepEqual(list.map(item => item.url), ['https://youtu.be/' + B, 'https://youtu.be/' + D]);
    assert.equal(h.musicLibrary.queue('alice').length, 2);
    assert.equal(h.cacheTools.calls.length, 0);
});

test('dashboard and player eject waiting placeholders without disturbing the current real request', async t => {
    const h = await setup(t);
    h.queues.set('alice', [viewer(A, 'Currently playing')]);
    const current = (await h.request('/api/channels/alice/current')).data.current;
    h.queues.get('alice').push(viewer(B, `YouTube video (${B})`), viewer(C, 'Next real song'), viewer(D, `YouTube video (${D})`));
    const [dashboard, player] = await Promise.all([h.api('/api/media/alice'), h.request('/api/channels/alice/current')]);
    assert.deepEqual(dashboard.data.media.map(item => item.id), [A, C]);
    assert.equal(player.data.current._playbackId, current._playbackId);
    assert.deepEqual(h.queues.get('alice').map(item => item.id), [A, C]);
    assert.equal(h.calls.filter(call => call.action === 'removemedia').length, 2);
    assert.equal(h.cacheTools.calls.some(call => call.command === 'yt-dlp' && [B, D].some(id => call.args.at(-1).endsWith(id))), false);
});

test('a placeholder current request is ejected without looking up or downloading that video', async t => {
    const checked = [];
    const h = await setup(t, { youtubeLookup: async url => {
        const id = new URL(url.searchParams.get('url')).searchParams.get('v');
        checked.push(id);
        return { ok: true, status: 200, json: async () => ({ title: 'Real song' }) };
    } });
    h.queues.set('alice', [viewer(A, `YouTube video (${A})`), viewer(B, 'Real song')]);
    const current = (await h.request('/api/channels/alice/current')).data.current;
    assert.equal(current.id, B);
    assert.equal(checked.includes(A), false);
    assert.equal(h.cacheTools.calls.some(call => call.command === 'yt-dlp' && call.args.at(-1).endsWith(A)), false);
});

test('loading a saved playlist excludes placeholders and reports the loaded count', async t => {
    const h = await setup(t);
    h.musicLibrary.saveAndLoad('alice', { id: 'old', title: 'Saved', items: [personal(A, `YouTube video (${A})`), personal(B, 'Real song')] });
    const loaded = await h.api('/api/local/alice/playlists/old/load', 'POST');
    assert.equal(loaded.data.total, 1);
    assert.deepEqual(h.musicLibrary.queue('alice').map(item => item.title), ['Real song']);
    assert.equal(h.musicLibrary.playlist('alice', 'old').items.length, 2);
});

test('imports omit placeholder titles and untitled entries without changing playable duplicates', async t => {
    const downloader = createDownloader({ entries: [
        { id: A, title: `YouTube video (${A})` }, { id: B, title: 'Real song' }, { id: C }, { id: B, title: 'Real song' }
    ] });
    const h = await setup(t, { spawn: downloader.spawn, youtubeLookup: async () => ({ ok: false, status: 503 }) });
    await h.api('/api/local/alice/playlist-import', 'POST', { url: 'https://youtube.com/playlist?list=PLtest123' });
    await h.settleImport();
    const job = (await h.api('/api/local/alice/playlist-import')).data.job;
    assert.equal(job.status, 'partial');
    assert.equal(job.saved, 2);
    assert.equal(job.skipped, 2);
    assert.deepEqual(h.musicLibrary.queue('alice').map(item => item.title), ['Real song', 'Real song']);
});

test('a placeholder title returned by metadata is never added as a new video', async t => {
    const h = await setup(t, { youtubeLookup: async () => ({ ok: true, status: 200, json: async () => ({ title: `YouTube video (${A})` }) }) });
    const added = await h.api('/api/mylist/alice/add', 'POST', { url: 'https://youtu.be/' + A });
    assert.equal(added.status, 422);
    assert.equal(added.data.code, 'YOUTUBE_PLACEHOLDER_TITLE');
    assert.deepEqual(h.musicLibrary.queue('alice'), []);
});
