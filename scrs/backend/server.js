'use strict';
require('dotenv').config();

const express  = require('express');
const session  = require('express-session');
const http     = require('http');
const path     = require('path');
const fs       = require('fs');
const { randomUUID, createHmac } = require('crypto');
const { spawn } = require('child_process');
const { TextDecoder } = require('util');
const multer   = require('multer');
const WebSocket = require('ws');
const { Server } = require('socket.io');
const { createPlaylistImporter } = require('./playlist-imports');
const { createMusicLibrary } = require('./music-library');
const { createAudioSettings } = require('./audio-settings');
const { createYouTubeCache } = require('./youtube-cache');
const { createYouTubeLookup, placeholderYouTubeVideoId } = require('./youtube-metadata');
const { upcomingMedia } = require('./prefetch-queue');
const { createPlaybackClock } = require('./playback-clock');
const { createStreamDeckTokens, createStreamDeckCommands } = require('./streamdeck');
const { FileSessionStore, persistentSessionSecret, REMEMBER_LOGIN_MS } = require('./session-store');

const app    = express();
const server = http.createServer(app);
const io     = new Server(server);
const LOCAL_MEDIA_ROOT = process.env.LOCAL_MEDIA_ROOT || path.join(__dirname, '../..', 'data', 'local-media');
const musicLibrary = createMusicLibrary(path.join(LOCAL_MEDIA_ROOT, '.library'));
const playbackClock = createPlaybackClock({ onChange: state => io.to(`ch:${state.channel}`).emit('playback:sync', state) });
const audioSettings = createAudioSettings(process.env.AUDIO_SETTINGS_ROOT || path.join(__dirname, '../..', 'data', 'audio-settings'));
const sessionDirectory = process.env.SESSION_STORE_ROOT || path.join(__dirname, '../..', 'data', 'sessions');
const sessionSecret = process.env.SESSION_SECRET || persistentSessionSecret(sessionDirectory);
const sessionStore = new FileSessionStore(sessionDirectory);
const streamDeckTokens = createStreamDeckTokens(process.env.STREAMDECK_TOKENS_ROOT || path.join(__dirname, '../..', 'data', 'streamdeck'));
const SESSION_COOKIE_NAME = 'mediashare.sid';
const trustProxy = String(process.env.TRUST_PROXY ?? '1');
app.set('trust proxy', /^\d+$/.test(trustProxy) ? Number(trustProxy) : trustProxy);

const BASTI_BASE = 'https://api.bastiwood.com';
const BASTI_WS_BASE = String(process.env.BASTI_WS_BASE || BASTI_BASE)
    .replace(/^http:/i, 'ws:')
    .replace(/^https:/i, 'wss:')
    .replace(/\/$/, '');
const BASTI_POLLING_ONLY = String(process.env.BASTI_POLLING_ONLY || 'true').toLowerCase() !== 'false';

const upstreamByChannel = new Map();
const localChannelSubscriberCounts = new Map();
const reconnectDelayByChannel = new Map();
const wsDisabledByChannel = new Set();
const pollTimerByChannel = new Map();
const lastMediaSignatureByChannel = new Map();

function mediaSignature(media) {
    return JSON.stringify(Array.isArray(media) ? media : []);
}

function emitQueueUpdate(channel, media = []) {
    io.to(`ch:${channel}`).emit('queue:update', { channel, media });
}

async function fetchChannelMedia(channel) {
    const data = await bastiGet(`/getallmedia/${encodeURIComponent(channel)}`);
    return Array.isArray(data?.media) ? data.media.map(item => decorateOwnerSong(channel, item)) : [];
}

async function pollChannelOnce(channel) {
    try {
        const media = await fetchChannelMedia(channel);
        const signature = mediaSignature(media);
        if (lastMediaSignatureByChannel.get(channel) !== signature) {
            lastMediaSignatureByChannel.set(channel, signature);
            emitQueueUpdate(channel, media);
        }
    } catch (err) {
        console.error(`Polling failed for ${channel}:`, err.message || err);
    }
}

function startPollingChannel(channel) {
    if (pollTimerByChannel.has(channel)) return;
    const timer = setInterval(() => {
        if (getSubscriberCount(channel) <= 0) {
            stopPollingChannel(channel);
            return;
        }
        pollChannelOnce(channel);
    }, 3000);
    pollTimerByChannel.set(channel, timer);
    pollChannelOnce(channel);
}

function stopPollingChannel(channel) {
    const timer = pollTimerByChannel.get(channel);
    if (timer) {
        clearInterval(timer);
        pollTimerByChannel.delete(channel);
    }
}

function resetReconnectDelay(channel) {
    reconnectDelayByChannel.set(channel, 2000);
}

function nextReconnectDelay(channel) {
    const current = reconnectDelayByChannel.get(channel) || 2000;
    const next = Math.min(current * 2, 30000);
    reconnectDelayByChannel.set(channel, next);
    return current;
}

function getSubscriberCount(channel) {
    return localChannelSubscriberCounts.get(channel) || 0;
}

function incrementSubscriberCount(channel) {
    localChannelSubscriberCounts.set(channel, getSubscriberCount(channel) + 1);
}

function decrementSubscriberCount(channel) {
    const next = getSubscriberCount(channel) - 1;
    if (next <= 0) localChannelSubscriberCounts.delete(channel);
    else localChannelSubscriberCounts.set(channel, next);
}

function disconnectUpstream(channel) {
    const ws = upstreamByChannel.get(channel);
    if (!ws) return;
    upstreamByChannel.delete(channel);
    try { ws.close(); } catch {}
}

function scheduleUpstreamReconnect(channel) {
    if (getSubscriberCount(channel) <= 0) return;
    if (wsDisabledByChannel.has(channel)) return;
    if (upstreamByChannel.has(channel)) return;
    const delay = nextReconnectDelay(channel);
    setTimeout(() => connectUpstreamChannel(channel), delay);
}

function connectUpstreamChannel(channel) {
    if (getSubscriberCount(channel) <= 0) return;
    if (upstreamByChannel.has(channel)) return;
    if (BASTI_POLLING_ONLY) {
        startPollingChannel(channel);
        return;
    }
    if (wsDisabledByChannel.has(channel)) {
        startPollingChannel(channel);
        return;
    }

    const url = `${BASTI_WS_BASE}/ws/getallmedia/${encodeURIComponent(channel)}`;
    const headers = process.env.BASTIAPI_KEY ? { 'x-api-key': process.env.BASTIAPI_KEY } : undefined;
    const ws = new WebSocket(url, headers ? { headers } : undefined);
    upstreamByChannel.set(channel, ws);

    ws.on('open', () => {
        resetReconnectDelay(channel);
        stopPollingChannel(channel);
        try { ws.send('refresh'); } catch {}
    });

    ws.on('message', raw => {
        try {
            const payload = JSON.parse(String(raw));
            const media = Array.isArray(payload?.media) ? payload.media : [];
            lastMediaSignatureByChannel.set(channel, mediaSignature(media));
            emitQueueUpdate(channel, media);
        } catch (err) {
            console.error(`Invalid upstream WS payload for ${channel}:`, err);
        }
    });

    ws.on('error', err => {
        const message = String(err?.message || err);
        if (message.includes('Unexpected server response: 404')) {
            wsDisabledByChannel.add(channel);
            console.warn(`Upstream WS unavailable for ${channel}; using polling fallback.`);
            disconnectUpstream(channel);
            startPollingChannel(channel);
            return;
        }
        console.error(`Upstream WS error for ${channel}:`, message);
    });

    ws.on('close', () => {
        if (upstreamByChannel.get(channel) === ws) upstreamByChannel.delete(channel);
        if (wsDisabledByChannel.has(channel)) {
            startPollingChannel(channel);
            return;
        }
        scheduleUpstreamReconnect(channel);
    });
}

// ── Proxy helpers (keeps BASTIAPI_KEY server-side) ────────────────────────────

async function bastiGet(path) {
    const r = await fetch(`${BASTI_BASE}${path}`, {
        headers: { 'x-api-key': process.env.BASTIAPI_KEY || '' }
    });
    return r.json();
}

async function bastiPost(path) {
    const r = await fetch(`${BASTI_BASE}${path}`, {
        method:  'POST',
        headers: { 'x-api-key': process.env.BASTIAPI_KEY || '' }
    });
    const data = await r.json();
    if (!r.ok || data?.success === false || data?.error)
        throw new Error(data?.error || `Basti request failed (${r.status})`);
    return data;
}

// Owner songs are marked by setting the username to US + channel name
// (e.g. channel "bastiwood" -> "USbastiwood"). The viewer-requests list filters
// these out. NOTE: the Twitch bot reads the song TITLE, not the username, so a
// username marker alone will NOT stop the bot pasting it — add a username check
// in the bot too if that matters.
function ownerUsernameFor(channel) {
    return 'US' + String(channel || '');
}

function isOwnerSong(item, channel) {
    if (!item) return false;
    if (item.owner_song === true) return true;
    const u = String(item.username || '');
    // Match US<channel> exactly, or any US-prefixed owner username as a fallback.
    return u === ownerUsernameFor(channel) || /^US./.test(u);
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function loadAccounts() {
    const bytes = fs.readFileSync(path.join(__dirname, '../..', 'conf', 'accounts.json'));
    let raw;
    try { raw = typeof bytes === 'string' ? bytes : new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch {
        throw Object.assign(new Error('Cannot read accounts: save conf/accounts.json as UTF-8, not Windows-1252/ANSI.'), { code: 'ACCOUNTS_ENCODING' });
    }
    const accounts = JSON.parse(raw.replace(/^\uFEFF/, '')).accounts;
    if (!Array.isArray(accounts)) throw new Error('Invalid accounts configuration.');
    return accounts;
}

function accountsReadError(err) { return err.code === 'ACCOUNTS_ENCODING' ? err.message : 'Cannot read accounts.'; }

function getAccountIdentifier(account) {
    return account?.channel || account?.username;
}

function normalizeIdentifier(value) {
    return String(value || '').trim().toLowerCase();
}

function getViewersForAccount(accounts, account) {
    const ownerIdentifiers = new Set(
        [account?.channel, account?.username]
            .filter(Boolean)
            .map(normalizeIdentifier)
    );

    return accounts
        .filter(other => {
            const accessList = other.access_accounts || [];
            return accessList.some(identifier => ownerIdentifiers.has(normalizeIdentifier(identifier)));
        })
        .map(getAccountIdentifier)
        .filter(Boolean);
}

function hasAccess(user, channel, accounts = loadAccounts()) {
    const requested = normalizeIdentifier(channel);
    const target = accounts.find(account => {
        const identifier = normalizeIdentifier(getAccountIdentifier(account));
        return identifier === requested || normalizeIdentifier(account.username) === requested;
    });

    if (!target) return false;

    if (
        normalizeIdentifier(getAccountIdentifier(target)) === normalizeIdentifier(user.channel)
        || normalizeIdentifier(target.username) === normalizeIdentifier(user.username)
    ) {
        return true;
    }

    const viewers = new Set((target.access_accounts || []).map(normalizeIdentifier));
    return viewers.has(normalizeIdentifier(user.channel)) || viewers.has(normalizeIdentifier(user.username));
}

// ── Personal list (persisted) + play-mode (per channel) ───────────────────────────

// Loop applies only to My List; viewer requests are always consumed once.
const modeByChannel   = new Map();
const promotedMyListByChannel = new Map();
const personalListWaitByChannel = new Map();
const retiredMyListSongs = new WeakSet();

function getMyList(channel) {
    return musicLibrary.queue(channel);
}

function getMode(channel) {
    if (!modeByChannel.has(channel)) modeByChannel.set(channel, {
        mode: 'requests', switchTurn: 'requests', mylistLoop: false
    });
    return modeByChannel.get(channel);
}

// Keep loadChannelMyList / saveChannelMyList as thin wrappers so existing call-sites stay untouched
function loadChannelMyList(channel) { return { items: getMyList(channel) }; }
function saveChannelMyList(channel, data) {
    data.items = (data.items || []).filter(item => !placeholderYouTubeVideoId(item.title || item.song_name));
    musicLibrary.setQueue(channel, data.items);
}

function prunePlaceholderMyList(channel) {
    const data = loadChannelMyList(channel);
    if (!data.items.some(item => placeholderYouTubeVideoId(item.title || item.song_name))) return;
    const playing = promotedMyListByChannel.get(channel);
    if (playing && placeholderYouTubeVideoId(playing.title || playing.song_name)) retiredMyListSongs.add(playing);
    saveChannelMyList(channel, data);
    io.to(`ch:${channel}`).emit('queue:update', { channel });
}

function clearChannelMyList(channel) {
    const playing = promotedMyListByChannel.get(channel);
    if (playing) retiredMyListSongs.add(playing);
    saveChannelMyList(channel, { items: [] });
}


function loadChannelMode(channel) { return getMode(channel); }
function saveChannelMode(channel, data) { modeByChannel.set(channel, data); }

// Preview, pop-out and OBS may all poll/finish at once. Serialize playback
// changes so a looping item is promoted once and a finish removes only one song.
const playbackLocks = new Map();
const playbackByChannel = new Map();

async function withPlaybackLock(channel, action) {
    const previous = playbackLocks.get(channel) || Promise.resolve();
    const pending = previous.catch(() => {}).then(action);
    playbackLocks.set(channel, pending);
    try {
        return await pending;
    } finally {
        if (playbackLocks.get(channel) === pending) playbackLocks.delete(channel);
    }
}

function playbackIdFor(channel, item) {
    if (!item) {
        playbackByChannel.delete(channel);
        playbackClock.clear(channel);
        return null;
    }
    const signature = JSON.stringify([
        item.id, item.url || item.media, item.song_name || item.title,
        item.username, item.platform || item.Platform
    ]);
    let playback = playbackByChannel.get(channel);
    if (!playback || playback.signature !== signature) {
        playback = { signature, id: randomUUID() };
        playbackByChannel.set(channel, playback);
    }
    playbackClock.select(channel, playback.id, audioSettings.get(channel), audioSettings.revision(channel));
    return playback.id;
}

function trustedMediaUrl(value, hosts) {
    try {
        const url = new URL(String(value));
        return url.protocol === 'https:' && hosts.includes(url.hostname) &&
            !url.username && !url.password && !url.port ? url : null;
    } catch { return null; }
}
function parseYouTubeVideoId(value) {
    if (/^[A-Za-z0-9_-]{11}$/.test(value)) return value;
    const url = trustedMediaUrl(value, ['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be']);
    if (!url) return null;
    const id = url.hostname === 'youtu.be' ? url.pathname.slice(1) :
        url.pathname === '/watch' ? url.searchParams.get('v') :
        url.pathname.match(/^\/(?:shorts|embed|v|e)\/([^/]+)$/)?.[1];
    return /^[A-Za-z0-9_-]{11}$/.test(id || '') ? id : null;
}
function canonicalSpotifyUrl(value) {
    const url = trustedMediaUrl(value, ['open.spotify.com']);
    const match = url?.pathname.match(/^\/(track|album|playlist)\/([A-Za-z0-9]+)\/?$/);
    return match ? 'https://open.spotify.com/' + match[1] + '/' + match[2] : null;
}

function parseYouTubePlaylistId(url) {
    const m = String(url).match(/[?&]list=([A-Za-z0-9_-]+)/);
    if (!m) return null;
    // Radio/mix playlists (RD..., UL...) cannot be expanded via the API or scrape
    // — ignore them so we fall through to single-video handling instead of
    // storing a useless un-expandable stub.
    const id = m[1];
    if (/^(RD|UL)/.test(id)) return null;
    return id;
}

const lookupYouTubeVideo = createYouTubeLookup({ fetch });


// ── Middleware ────────────────────────────────────────────────────────────────

// The static server decodes URLs. Normalize the path here too, so encoded
// directory names cannot expose private config or persistent session records.
app.use((req, res, next) => {
    let pathname;
    try { pathname = path.posix.normalize('/' + decodeURIComponent(req.path)).toLowerCase(); }
    catch { return res.status(400).end(); }
    if (['/conf', '/.env', '/data'].some(root => pathname === root || pathname.startsWith(root + '/')))
        return res.status(403).end();
    next();
});

app.use('/api', (_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
app.use(express.json());
app.use(express.urlencoded({ extended: false }));

app.use(session({
    name:              SESSION_COOKIE_NAME,
    secret:            sessionSecret,
    store:             sessionStore,
    resave:            false,
    saveUninitialized: false,
    rolling:           true,
    cookie: { httpOnly: true, sameSite: 'lax', secure: 'auto', maxAge: REMEMBER_LOGIN_MS }
}));

app.use((_req, res, next) => {
    res.setHeader('Content-Security-Policy', "media-src 'self'; frame-src 'self' https://open.spotify.com; object-src 'none'; base-uri 'self'");
    next();
});
app.use(express.static(path.join(__dirname, '../..')));

// Suppress favicon 404
app.get('/favicon.ico', (_req, res) => res.status(204).end());

function requireAuth(req, res, next) {
    if (!req.session.user) return res.status(401).json({ error: 'Not logged in.' });
    let accounts;
    try { accounts = loadAccounts(); }
    catch (err) { return res.status(503).json({ error: accountsReadError(err) }); }
    const account = accounts.find(a => a.username === req.session.user.username);
    if (!account || req.session.authVersion !== authenticationVersion(account)) {
        return req.session.destroy(() => {
            clearLoginCookie(req, res);
            res.status(401).json({ error: 'Please sign in again.' });
        });
    }
    req.session.user = sessionUser(account, accounts);
    next();
}

function authenticationVersion(account) {
    return createHmac('sha256', sessionSecret).update(JSON.stringify([account.username, account.password])).digest('hex');
}

function sessionUser(account, accounts) {
    return { username: account.username, channel: account.channel || account.username.toLowerCase(),
        access_accounts: getViewersForAccount(accounts, account) };
}

function clearLoginCookie(req, res) {
    res.clearCookie(SESSION_COOKIE_NAME, { path: '/', httpOnly: true, sameSite: 'lax', secure: req.secure });
}

// ── Auth ──────────────────────────────────────────────────────────────────────

app.post('/api/auth/login', (req, res) => {
    const { username, password, rememberMe = true } = req.body;
    if (!username || !password) return res.status(400).json({ error: 'Missing credentials.' });
    if (typeof rememberMe !== 'boolean') return res.status(400).json({ error: 'rememberMe must be a boolean.' });

    let accounts;
    try { accounts = loadAccounts(); }
    catch (err) { return res.status(500).json({ error: accountsReadError(err) }); }

    const account = accounts.find(a => a.username === username && a.password === password);
    if (!account) return res.status(401).json({ error: 'Invalid username or password.' });

    req.session.regenerate(err => {
        if (err) return res.status(500).json({ error: 'Session error.' });
        req.session.user = sessionUser(account, accounts);
        req.session.authVersion = authenticationVersion(account);
        req.session.cookie.maxAge = rememberMe ? REMEMBER_LOGIN_MS : null;
        req.session.save(err => {
            if (err) return res.status(500).json({ error: 'Could not save login session.' });
            res.json({ success: true, user: req.session.user });
        });
    });
});

app.post('/api/auth/logout', (req, res) => {
    req.session.destroy(err => {
        if (err) return res.status(500).json({ error: 'Could not log out.' });
        clearLoginCookie(req, res);
        res.json({ success: true });
    });
});

app.get('/api/auth/me', requireAuth, (req, res) => {
    res.json({ user: req.session.user });
});

// ── Media — proxy to api.bastiwood.com ───────────────────────────────────────

// GET all media for an owner (dashboard). Owner songs (pushed via add_media_top)
// are filtered OUT of the viewer-requests list — they're shown only in Now Playing.
app.get('/api/media/:owner', requireAuth, async (req, res) => {
    if (!hasAccess(req.session.user, req.params.owner))
        return res.status(403).json({ error: 'Access denied.' });
    return withPlaybackLock(req.params.owner, async () => {
        try {
            const data = await bastiGet(`/getallmedia/${req.params.owner}`);
            const media = await prunePlaceholderMedia(req.params.owner, Array.isArray(data.media) ? data.media : []);
            // Keep the currently-playing item (index 0) even if it's an owner song so
            // Now Playing can show it; drop owner songs from the rest of the list.
            const cleaned = media.filter((item, i) =>
                i === 0 || !isOwnerSong(item, req.params.owner)
            );
            res.json({ ...data, media: cleaned.map(item => decorateOwnerSong(req.params.owner, item)) });
        } catch {
            res.status(502).json({ error: 'Could not reach api.bastiwood.com' });
        }
    });
});

// Remove a media item by index (dashboard X button)
app.post('/api/media/:owner/remove/:index', requireAuth, async (req, res) => {
    if (!hasAccess(req.session.user, req.params.owner))
        return res.status(403).json({ error: 'Access denied.' });
    try {
        const data = await bastiPost(`/removemedia/${req.params.owner}/${req.params.index}`);
        if (req.params.index === '0') {
            playbackByChannel.delete(req.params.owner);
            personalListWaitByChannel.delete(req.params.owner);
            promotedMyListByChannel.delete(req.params.owner);
        }
        io.to(`ch:${req.params.owner}`).emit('queue:update', { channel: req.params.owner });
        res.json(data);
    } catch {
        res.status(502).json({ error: 'Could not reach api.bastiwood.com' });
    }
});

// Push an OWNER song to the FRONT of the Basti queue (used when a My List song
// becomes current). Calls Basti's /setmediatop route, which mirrors /setmedia
// but inserts at index 0. The owner marker is the username (US<channel>); Basti
// also tags it owner_song: true. Send our title, especially for uploaded files.
async function pushOwnerSongToBasti(channel, item) {
    const rawUrl = item?.url || item?.media || '';
    const user   = ownerUsernameFor(channel);   // US<channel> marks it as an owner song

    // The /setmediatop/{...}/{media:path} route loses everything after '?',
    // so a normal watch?v=ID URL arrives as '.../watch' with no id. To avoid
    // that entirely, convert YouTube links to a query-free youtu.be/<id> form
    // (Basti's set_media_top handles youtu.be via its '/'-split fallback).
    let media = rawUrl;
    const ytId = parseYouTubeVideoId(rawUrl);
    if (ytId) {
        media = `https://youtu.be/${ytId}`;
    }

    const encodedMedia = encodeURIComponent(media);
    const metadata = new URLSearchParams();
    if (item.title || item.song_name) metadata.set('song_name', item.title || item.song_name);
    if (item.platform) metadata.set('platform', item.platform);
    return bastiPost(`/setmediatop/${encodeURIComponent(channel)}/${encodeURIComponent(user)}/${encodedMedia}?${metadata}`);
}

// ── Personal list (stored locally per channel) ────────────────────────────────

app.get('/api/mylist/:owner', requireAuth, (req, res) => {
    if (!hasAccess(req.session.user, req.params.owner))
        return res.status(403).json({ error: 'Access denied.' });
    prunePlaceholderMyList(req.params.owner);
    res.json(loadChannelMyList(req.params.owner));
});

app.post('/api/mylist/:owner/add', requireAuth, async (req, res) => {
    if (!hasAccess(req.session.user, req.params.owner))
        return res.status(403).json({ error: 'Access denied.' });

    const { url } = req.body;
    if (!url || typeof url !== 'string' || !url.trim())
        return res.status(400).json({ error: 'URL required.' });

    const rawUrl = url.trim();
    const added = [];
    const now = new Date().toISOString();
    const playlistId = parseYouTubePlaylistId(rawUrl);
    if (playlistId) {
        try {
            const job = playlistImporter.start(req.params.owner, { url: rawUrl });
            return res.status(202).json({ success: true, job });
        } catch (err) {
            return res.status(err.status || 500).json({ error: err.message });
        }
    }
    const videoId = parseYouTubeVideoId(rawUrl);
    if (videoId) {
        const metadata = await lookupYouTubeVideo(videoId);
        if (metadata.unavailable)
            return res.status(422).json({ error: 'This YouTube video does not exist or is no longer available.', code: 'YOUTUBE_UNAVAILABLE' });
        const title = metadata.title?.trim();
        if (!title || placeholderYouTubeVideoId(title))
            return res.status(422).json({ error: 'YouTube videos without a resolved title are not added to the list.', code: 'YOUTUBE_PLACEHOLDER_TITLE' });
        added.push({ url: `https://youtu.be/${videoId}`, title, platform: 'youtube', addedAt: now });
    } else if (canonicalSpotifyUrl(rawUrl)) {
        added.push({ url: canonicalSpotifyUrl(rawUrl), title: 'Spotify Track', platform: 'spotify', addedAt: now });
    } else {
        return res.status(400).json({ error: 'Unsupported media URL.' });
    }
    const data = loadChannelMyList(req.params.owner);
    data.items.push(...added);
    saveChannelMyList(req.params.owner, data);
    res.json({ success: true, added, total: data.items.length });
});

app.post('/api/mylist/:owner/remove/:index', requireAuth, (req, res) => {
    if (!hasAccess(req.session.user, req.params.owner))
        return res.status(403).json({ error: 'Access denied.' });

    const index = parseInt(req.params.index, 10);
    const data  = loadChannelMyList(req.params.owner);

    if (isNaN(index) || index < 0 || index >= data.items.length)
        return res.status(400).json({ error: 'Invalid index.' });

    data.items.splice(index, 1);
    saveChannelMyList(req.params.owner, data);
    res.json({ success: true, total: data.items.length });
});

app.delete('/api/mylist/:owner', requireAuth, (req, res) => {
    if (!hasAccess(req.session.user, req.params.owner))
        return res.status(403).json({ error: 'Access denied.' });
    clearChannelMyList(req.params.owner);
    res.json({ success: true });
});

app.post('/api/mylist/:owner/shuffle', requireAuth, (req, res) => {
    const channel = req.params.owner;
    if (!hasAccess(req.session.user, channel))
        return res.status(403).json({ error: 'Access denied.' });

    const data = loadChannelMyList(channel);
    // Fisher-Yates gives every ordering the same chance and keeps duplicates.
    const next = data.items.filter(item => item._playNext);
    const shuffled = data.items.filter(item => !item._playNext);
    for (let i = shuffled.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    data.items = [...next, ...shuffled];
    saveChannelMyList(channel, data);
    io.to(`ch:${channel}`).emit('queue:update', { channel });
    res.json({ success: true, items: data.items });
});

// ── Mode API ──────────────────────────────────────────────────────────────────

app.get('/api/mode/:channel', requireAuth, (req, res) => {
    if (!hasAccess(req.session.user, req.params.channel))
        return res.status(403).json({ error: 'Access denied.' });
    res.json(loadChannelMode(req.params.channel));
});

app.post('/api/mode/:channel', requireAuth, (req, res) => {
    if (!hasAccess(req.session.user, req.params.channel))
        return res.status(403).json({ error: 'Access denied.' });
    const { mode, mylistLoop } = req.body;
    const valid = ['requests', 'mylist', 'switch'];
    if (mode !== undefined && !valid.includes(mode))
        return res.status(400).json({ error: 'Invalid mode.' });
    if (mylistLoop !== undefined && typeof mylistLoop !== 'boolean')
        return res.status(400).json({ error: 'mylistLoop must be a boolean.' });
    if (mode === undefined && mylistLoop === undefined)
        return res.status(400).json({ error: 'A mode or mylistLoop setting is required.' });
    const data = loadChannelMode(req.params.channel);
    if (mode !== undefined) {
        data.mode = mode;
        if (mode === 'switch') data.switchTurn = 'requests';
    }
    if (mylistLoop !== undefined && mylistLoop !== data.mylistLoop) {
        data.mylistLoop = mylistLoop;
        // Toggling during a song also applies to that song. Retain it when
        // enabling loop, and avoid one extra replay when disabling loop.
        const playing = promotedMyListByChannel.get(req.params.channel);
        const list = getMyList(req.params.channel);
        const index = playing ? list.indexOf(playing) : -1;
        if (mylistLoop && playing && !playing._playNext && !retiredMyListSongs.has(playing) && index === -1) list.push(playing);
        if (!mylistLoop && index !== -1) list.splice(index, 1);
        saveChannelMyList(req.params.channel, { items: list });
    }
    saveChannelMode(req.params.channel, data);
    io.to(`ch:${req.params.channel}`).emit('queue:update', { channel: req.params.channel });
    res.json({ success: true, ...data });
});

// Promote once under the channel playback lock. Looping rotates the item to
// the tail, so the displayed list always shows the upcoming playback order.
async function promoteMyListHeadToBasti(ch) {
    const listData = loadChannelMyList(ch);
    if (listData.items.length === 0) return false;
    const head = listData.items[0];

    try {
        await pushOwnerSongToBasti(ch, head);
        promotedMyListByChannel.set(ch, head);
        // A user may remove, clear or shuffle the list during the upstream
        // request. Find this exact entry again; never restore a deleted song.
        const current = loadChannelMyList(ch);
        const index = current.items.indexOf(head);
        if (index !== -1) {
            current.items.splice(index, 1);
            if (loadChannelMode(ch).mylistLoop && !head._playNext) current.items.push(head);
            saveChannelMyList(ch, current);
        }
        playbackByChannel.delete(ch);
        io.to(`ch:${ch}`).emit('queue:update', { channel: ch });
        return true;
    } catch (e) {
        console.error(`Failed to push owner song to Basti for ${ch}:`, e.message || e);
        // Keep the list unchanged when promotion fails.
        return false;
    }
}

// Download and validate complete media before playback; upcoming tracks share
// this bounded disk cache. No signed YouTube URL is passed to the browser.
const LOUDNORM_FILTER = 'loudnorm=I=-14:TP=-1.5:LRA=11';
function cacheSetting(name, fallback, min, max) {
    const value = Number(process.env[name]);
    return Number.isFinite(value) && process.env[name] !== undefined
        ? Math.max(min, Math.min(max, value)) : fallback;
}
const YOUTUBE_PREFETCH_COUNT = Math.floor(cacheSetting('YOUTUBE_PREFETCH_COUNT', 3, 0, 10));
const youtubeCacheMB = cacheSetting('YOUTUBE_CACHE_MAX_MB', 1024, 16, 10240);
const youtubeCache = createYouTubeCache({
    root: process.env.YOUTUBE_CACHE_ROOT || path.join(__dirname, '../..', 'data', 'youtube-cache'),
    maxBytes: youtubeCacheMB * 1024 * 1024,
    maxEntryBytes: Math.min(youtubeCacheMB, cacheSetting('YOUTUBE_CACHE_ENTRY_MB', 128, 1, 1024)) * 1024 * 1024,
    ttlMs: cacheSetting('YOUTUBE_CACHE_TTL_HOURS', 6, 0.1, 168) * 60 * 60 * 1000,
    downloadTimeoutMs: cacheSetting('YOUTUBE_DOWNLOAD_TIMEOUT_SECONDS', 180, 10, 900) * 1000,
    loudnorm: LOUDNORM_FILTER,
    onError: (id, err) => console.error(`YouTube preparation ${id}: ${err.code}: ${err.message}`)
});
const youtubeVideoCacheMB = cacheSetting('YOUTUBE_VIDEO_CACHE_MAX_MB', 1024, 16, 10240);
const youtubeVideoCache = createYouTubeCache({
    root: process.env.YOUTUBE_VIDEO_CACHE_ROOT || path.join(__dirname, '../..', 'data', 'youtube-video-cache'),
    mediaType: 'video',
    onActivity: busy => youtubeCache.pausePrefetch(busy),
    maxBytes: youtubeVideoCacheMB * 1024 * 1024,
    maxEntryBytes: Math.min(youtubeVideoCacheMB, cacheSetting('YOUTUBE_VIDEO_CACHE_ENTRY_MB', 256, 1, 1024)) * 1024 * 1024,
    ttlMs: cacheSetting('YOUTUBE_CACHE_TTL_HOURS', 6, 0.1, 168) * 60 * 60 * 1000,
    downloadTimeoutMs: cacheSetting('YOUTUBE_DOWNLOAD_TIMEOUT_SECONDS', 180, 10, 900) * 1000,
    loudnorm: LOUDNORM_FILTER,
    onError: (id, err) => console.error(`YouTube video preparation ${id}: ${err.code}: ${err.message}`)
});
const youtubeMediaCaches = { video: youtubeVideoCache, audio: youtubeCache };
function validYouTubeMediaId(req, res) {
    if (/^[A-Za-z0-9_-]{11}$/.test(req.params.videoId || '')) return true;
    res.status(400).json({ error: 'Invalid video id.' });
    return false;
}
function youtubePreparationError(res, err) {
    if (res.destroyed || res.headersSent) return;
    res.status(err.status || 502).json({ status: 'failed', error: err.status ? err.message : 'Could not prepare YouTube media.',
        code: err.code || 'PREPARATION_FAILED' });
}

// Preparation is asynchronous so reverse proxies and browser media timeouts do
// not abort a long first download. The overlay polls until the file is ready.
for (const [mediaType, cache] of Object.entries(youtubeMediaCaches)) {
    app.get(`/api/yt-${mediaType}/:videoId/info`, (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        if (!validYouTubeMediaId(req, res)) return;
        try {
            const state = cache.request(req.params.videoId, { retry: req.query.retry === '1' });
            if (state.status === 'preparing') {
                res.setHeader('Retry-After', '1');
                return res.status(202).json(state);
            }
            const { httpStatus, ...body } = state;
            res.status(httpStatus || 200).json(body);
        } catch (err) { youtubePreparationError(res, err); }
    });

    // Only completed, checked, same-origin MP3/MP4 files are served. sendFile supplies byte
    // ranges and Content-Length for seeking and reliable completion detection.
    app.get(`/api/yt-${mediaType}/:videoId`, async (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        if (!validYouTubeMediaId(req, res)) return;
        let lease;
        try {
            lease = cache.acquire(req.params.videoId);
            res.once('finish', lease.release);
            res.once('close', lease.release);
            const entry = await lease.ready;
            if (res.destroyed) return;
            res.type(mediaType === 'video' ? 'video/mp4' : 'audio/mpeg');
            res.sendFile(entry.file, { dotfiles: 'allow' }, err => {
                if (!err) return;
                if (res.headersSent) res.destroy(err);
                else youtubePreparationError(res, err);
            });
        } catch (err) {
            lease?.release();
            youtubePreparationError(res, err);
        }
    });
}

// ── Overlay endpoints (no auth — used by OBS browser source) ─────────────────

app.get('/api/channels/:ch/audio-settings', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ settings: audioSettings.get(req.params.ch), revision: audioSettings.revision(req.params.ch) });
});

app.post('/api/channels/:ch/audio-settings', requireAuth, (req, res) => {
    const channel = req.params.ch;
    if (!hasAccess(req.session.user, channel))
        return res.status(403).json({ error: 'Access denied.' });
    try {
        const settings = audioSettings.update(channel, req.body);
        emitAudioSettings(channel, settings);
        res.json({ success: true, settings, revision: audioSettings.revision(channel) });
    } catch (err) {
        res.status(err.status || 500).json({ error: err.status ? err.message : 'Could not save audio settings.' });
    }
});

// Lightweight clock endpoints never promote or consume queue entries.
app.get('/api/channels/:ch/playback', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ playback: playbackClock.snapshot(req.params.ch) });
});
app.post('/api/channels/:ch/playback/report', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(playbackClock.report(req.params.ch, req.body));
});
app.post('/api/channels/:ch/playback/seek', requireAuth, (req, res) => {
    if (!hasAccess(req.session.user, req.params.ch)) return res.status(403).json({ error: 'Access denied.' });
    try { res.json(playbackClock.seek(req.params.ch, req.body)); }
    catch (err) { res.status(err.status || 500).json({ error: err.status ? err.message : 'Could not seek playback.' }); }
});

// Recheck existing queues as well as new imports. Results are shared briefly so
// several players polling one song do not repeat external metadata requests.
const playbackAvailability = new Map();
async function unavailableYouTubeId(item, mediaType) {
    const placeholder = placeholderYouTubeVideoId(item?.song_name || item?.title);
    const id = parseYouTubeVideoId(item?.url || item?.media || '');
    if (placeholder) return id || placeholder;
    if (!id) return null;
    const cachedFailure = youtubeMediaCaches[mediaType].status(id);
    if (cachedFailure.status === 'failed' && cachedFailure.code === 'YOUTUBE_UNAVAILABLE') return id;
    let check = playbackAvailability.get(id);
    if (!check || check.expires <= Date.now()) {
        check = { expires: Date.now() + 60000, result: lookupYouTubeVideo(id) };
        playbackAvailability.delete(id);
        playbackAvailability.set(id, check);
        if (playbackAvailability.size > 512) playbackAvailability.delete(playbackAvailability.keys().next().value);
    }
    return (await check.result).unavailable ? id : null;
}

function retireUnavailableMyListVideo(channel, videoId) {
    const playing = promotedMyListByChannel.get(channel);
    if (playing && parseYouTubeVideoId(playing.url || playing.media || '') === videoId) retiredMyListSongs.add(playing);
    const data = loadChannelMyList(channel);
    data.items = data.items.filter(item => parseYouTubeVideoId(item.url || item.media || '') !== videoId);
    saveChannelMyList(channel, data);
}

// Call only while holding the channel playback lock.
async function consumePlaybackHead(ch, unavailableVideoId = null) {
    await bastiPost(`/removemedia/${encodeURIComponent(ch)}/0`);
    // Invalidate before disk writes so a duplicate finish cannot consume the
    // successor even if saving the personal queue fails.
    personalListWaitByChannel.delete(ch);
    playbackByChannel.delete(ch);
    playbackClock.clear(ch);
    if (unavailableVideoId) retireUnavailableMyListVideo(ch, unavailableVideoId);
    promotedMyListByChannel.delete(ch);
    const modeData = loadChannelMode(ch);
    if (modeData.mode === 'switch') {
        modeData.switchTurn = modeData.switchTurn === 'mylist' ? 'requests' : 'mylist';
        saveChannelMode(ch, modeData);
    }
    io.to(`ch:${ch}`).emit('queue:update', { channel: ch });
    return { success: true, advanced: true };
}

// Call under the playback lock. Remove from the tail so queue indexes remain
// correct; verify each entry again in case the external queue changed meanwhile.
async function prunePlaceholderMedia(channel, media) {
    let changed = false;
    let latestMedia = media;
    for (let index = media.length - 1; index >= 0; index--) {
        const item = decorateOwnerSong(channel, media[index]);
        const placeholder = placeholderYouTubeVideoId(item?.song_name || item?.title);
        if (!placeholder) continue;
        const latest = await bastiGet(`/getallmedia/${encodeURIComponent(channel)}`);
        latestMedia = Array.isArray(latest.media) ? latest.media : [];
        if (songIdentity(latestMedia[index]) !== songIdentity(media[index])) continue;
        if (index === 0) await consumePlaybackHead(channel, parseYouTubeVideoId(item.url || item.media || '') || placeholder);
        else await bastiPost(`/removemedia/${encodeURIComponent(channel)}/${index}`);
        changed = true;
    }
    if (!changed) return latestMedia;
    io.to(`ch:${channel}`).emit('queue:update', { channel });
    const latest = await bastiGet(`/getallmedia/${encodeURIComponent(channel)}`);
    return Array.isArray(latest.media) ? latest.media : [];
}

// Get the current (first) item — respects play mode.
// For 'mylist'/'switch' sources, owner songs are routed THROUGH the Basti queue
// (front row) so they appear in the top slot for the Twitch bot. We push the
// head My List item to Basti, then always read the current item from Basti.
app.get('/api/channels/:ch/current', async (req, res) => {
    const ch = req.params.ch;
    return withPlaybackLock(ch, async () => {
        const modeData = loadChannelMode(ch);

        try {
            let media = [];
            try {
                const data = await bastiGet(`/getallmedia/${ch}`);
                media = Array.isArray(data.media) ? data.media : [];
            } catch {
                return res.status(502).json({ error: 'Could not reach api.bastiwood.com' });
            }

            if (req.query.observe !== '1') {
                prunePlaceholderMyList(ch);
                media = await prunePlaceholderMedia(ch, media);
            }

            // Discard confirmed missing songs before sending them to a player,
            // including old saved entries that predate import validation.
            for (let checked = 0; ; checked++) {
                if (checked === 20) return res.status(202).json({ current: null, playback: null });
                const { mode } = modeData;
                const effectiveSource = mode === 'switch' ? modeData.switchTurn : mode;
                const topIsOwner = isOwnerSong(media[0], ch);
                if (!topIsOwner) promotedMyListByChannel.delete(ch);

                // Viewer-request songs available right now = anything in the Basti queue
                // that isn't an owner (My List) song.
                const hasViewerSong = media.some(item => !isOwnerSong(item, ch));
                const hasMyListSong = loadChannelMyList(ch).items.length > 0;

                // Decide whether to promote a My List song into Basti's front row now:
                //  - 'mylist' mode : always prefer My List.
                //  - 'switch' mode : when it's My List's turn (effectiveSource === 'mylist').
                //  - ANY mode      : automatic fallback — if there's no viewer song to
                //                    play but a personal-list song exists, promote it so
                //                    the overlay never dead-ends on an empty viewer list.
                const waitingFor = personalListWaitByChannel.get(ch);
                const waitingForCurrent = waitingFor && waitingFor === songIdentity(media[0]);
                if (!waitingForCurrent) personalListWaitByChannel.delete(ch);
                const playNext = getMyList(ch)[0]?._playNext === true;
                const wantMyList =
                    !waitingForCurrent && !topIsOwner && hasMyListSong &&
                    (playNext || effectiveSource === 'mylist' || !hasViewerSong);

                if (wantMyList && req.query.observe !== '1') {
                    const unavailable = await unavailableYouTubeId(getMyList(ch)[0], 'audio');
                    if (unavailable) {
                        retireUnavailableMyListVideo(ch, unavailable);
                        io.to(`ch:${ch}`).emit('queue:update', { channel: ch });
                        continue;
                    }
                    const pushed = await promoteMyListHeadToBasti(ch);
                    if (pushed) {
                        const data = await bastiGet(`/getallmedia/${ch}`);
                        media = Array.isArray(data.media) ? data.media : [];
                    }
                }

                if (req.query.observe !== '1') {
                    const unavailable = await unavailableYouTubeId(decorateOwnerSong(ch, media[0]), isOwnerSong(media[0], ch) ? 'audio' : 'video');
                    if (unavailable) {
                        const latest = await bastiGet(`/getallmedia/${encodeURIComponent(ch)}`);
                        const latestMedia = Array.isArray(latest.media) ? latest.media : [];
                        if (songIdentity(latestMedia[0]) === songIdentity(media[0])) await consumePlaybackHead(ch, unavailable);
                        const refreshed = await bastiGet(`/getallmedia/${encodeURIComponent(ch)}`);
                        media = Array.isArray(refreshed.media) ? refreshed.media : [];
                        continue;
                    }
                }
                break;
            }

            const current = media[0]
                ? { ...decorateOwnerSong(ch, media[0]), _source: isOwnerSong(media[0], ch) ? 'mylist' : 'requests' }
                : null;
            const playbackId = playbackIdFor(ch, current);
            if (current) current._playbackId = playbackId;
            // Read-only simulation: warming files must never promote, rotate or
            // consume queue entries. Local uploads already have their own files.
            const upcoming = upcomingMedia({ queue: media, personal: getMyList(ch), mode: modeData,
                isOwner: item => isOwnerSong(item, ch), count: YOUTUBE_PREFETCH_COUNT });
            for (const [type, cache] of Object.entries(youtubeMediaCaches)) {
                const matches = item => item && (item._source === 'requests' ? 'video' : 'audio') === type;
                // Warm viewer requests first even while personal songs are
                // playing. Download priority does not change the playback mode.
                const candidates = type === 'video' ? media.slice(1).filter(item => !isOwnerSong(item, ch)) : upcoming.filter(matches);
                const ids = [...new Set(candidates.map(item => parseYouTubeVideoId(item.url || item.media || '')).filter(Boolean))]
                    .slice(0, YOUTUBE_PREFETCH_COUNT);
                cache.plan(ch, matches(current) ? parseYouTubeVideoId(current.url || current.media || '') : null, ids);
            }
            res.json({ current, playback: playbackClock.snapshot(ch) });
        } catch (e) {
            console.error('current failed:', e.message || e);
            res.status(502).json({ error: 'Could not reach api.bastiwood.com' });
        }
    });
});

// Advance the queue (video ended in overlay).
// Everything (owner songs included) now lives in the Basti queue, so advancing
// is simply removing index 0 from Basti. In 'switch' mode we flip whose turn is
// next so the following /current call promotes a My List song (or not).
async function advancePlayback(ch, playbackId, onlyIfPlaying = false, unavailable = null) {
    return withPlaybackLock(ch, async () => {
        if (playbackId && playbackId !== playbackByChannel.get(ch)?.id)
            return { success: true, advanced: false };
        if (unavailable && (!playbackId || !Object.hasOwn(youtubeMediaCaches, unavailable.mediaType)
            || !/^[A-Za-z0-9_-]{11}$/.test(unavailable.videoId || '')))
            return { success: true, advanced: false };
        if (onlyIfPlaying || unavailable) {
            const current = await bastiGet(`/getallmedia/${encodeURIComponent(ch)}`);
            if (!Array.isArray(current.media) || !current.media.length)
                return { success: true, advanced: false };
            if (unavailable) {
                const item = current.media[0];
                const type = isOwnerSong(item, ch) ? 'audio' : 'video';
                const failure = youtubeMediaCaches[type].status(unavailable.videoId);
                if (type !== unavailable.mediaType || parseYouTubeVideoId(item.url || item.media || '') !== unavailable.videoId
                    || failure.status !== 'failed' || failure.code !== 'YOUTUBE_UNAVAILABLE')
                    return { success: true, advanced: false };
            }
        }
        return consumePlaybackHead(ch, unavailable?.videoId);
    });
}

app.post('/api/channels/:ch/next', async (req, res) => {
    try { res.json(await advancePlayback(req.params.ch, req.body.playbackId, false, req.body.unavailable || null)); }
    catch { res.status(502).json({ error: 'Could not reach api.bastiwood.com' }); }
});

// ── Stream Deck pairing and channel-scoped remote controls ─────────────────

function emitAudioSettings(channel, settings) {
    playbackClock.settings(channel, settings, audioSettings.revision(channel));
    io.to(`ch:${channel}`).emit('audio:settings', { channel, settings, revision: audioSettings.revision(channel) });
}
function streamDeckState(channel) {
    return { channel, settings: audioSettings.get(channel), revision: audioSettings.revision(channel), playbackId: playbackByChannel.get(channel)?.id || null };
}
const streamDeckCommand = createStreamDeckCommands({
    audioSettings,
    state: streamDeckState,
    skip: (channel, playbackId) => advancePlayback(channel, playbackId, true),
    onSettings: emitAudioSettings
});

function requireStreamDeck(req, res, next) {
    res.setHeader('Cache-Control', 'no-store');
    const connection = streamDeckTokens.find(req.get('authorization'));
    if (!connection) return res.status(401).json({ error: 'Connect Stream Deck using a dashboard token.' });
    let accounts;
    try { accounts = loadAccounts(); }
    catch { return res.status(503).json({ error: 'Cannot read accounts.' }); }
    const account = accounts.find(item => item.username === connection.username);
    if (!account || authenticationVersion(account) !== connection.authVersion)
        return res.status(401).json({ error: 'Create a new Stream Deck token in the dashboard.' });
    if (!hasAccess(sessionUser(account, accounts), connection.channel, accounts))
        return res.status(403).json({ error: 'Channel access was removed.' });
    req.streamDeckChannel = connection.channel;
    next();
}

app.get('/api/streamdeck/:channel/connection', requireAuth, (req, res) => {
    if (!hasAccess(req.session.user, req.params.channel)) return res.status(403).json({ error: 'Access denied.' });
    res.setHeader('Cache-Control', 'no-store');
    res.json({ connection: streamDeckTokens.status(req.session.user.username, req.params.channel) });
});
app.post('/api/streamdeck/:channel/connection', requireAuth, (req, res) => {
    if (!hasAccess(req.session.user, req.params.channel)) return res.status(403).json({ error: 'Access denied.' });
    res.setHeader('Cache-Control', 'no-store');
    try { res.status(201).json(streamDeckTokens.create(req.session.user.username, req.params.channel, req.session.authVersion)); }
    catch { res.status(500).json({ error: 'Could not save the Stream Deck connection.' }); }
});
app.delete('/api/streamdeck/:channel/connection', requireAuth, (req, res) => {
    if (!hasAccess(req.session.user, req.params.channel)) return res.status(403).json({ error: 'Access denied.' });
    try {
        streamDeckTokens.revoke(req.session.user.username, req.params.channel);
        res.json({ success: true });
    } catch { res.status(500).json({ error: 'Could not disconnect Stream Deck.' }); }
});
app.get('/api/streamdeck/state', requireStreamDeck, (req, res) => res.json(streamDeckState(req.streamDeckChannel)));
app.post('/api/streamdeck/control', requireStreamDeck, async (req, res) => {
    try { res.json(await streamDeckCommand(req.streamDeckChannel, req.body)); }
    catch (err) { res.status(err.status || 502).json({ error: err.status ? err.message : 'Could not control playback. Please try again.' }); }
});
app.get('/api/streamdeck/plugin', (_req, res) => {
    res.download(path.join(__dirname, '../..', 'streamdeck', 'com.bastiwood.mediashare.streamDeckPlugin'));
});

// ── Webhook (api.bastiwood.com pushes new media to us) ───────────────────────

app.post('/api/webhook/:ch', (req, res) => {
    const key = req.headers['x-api-key'] || (req.headers['authorization'] || '').replace(/^Bearer\s+/i, '');
    if (!process.env.BASTIAPI_KEY || key !== process.env.BASTIAPI_KEY)
        return res.status(401).json({ error: 'Unauthorized.' });

    // Just signal connected clients to refresh — api.bastiwood.com is source of truth
    io.to(`ch:${req.params.ch}`).emit('queue:update', { channel: req.params.ch });
    res.status(200).json({ success: true });
});

// ── Local music: saved YouTube playlists and uploaded MP3s ───────────────────

function songIdentity(item) {
    return item ? JSON.stringify([item.id || null, item.media || item.url, item.username]) : null;
}

function decorateOwnerSong(channel, item) {
    const playing = promotedMyListByChannel.get(channel);
    if (!playing || !isOwnerSong(item, channel)) return item;
    const sameMedia = (parseYouTubeVideoId(playing.url) && parseYouTubeVideoId(playing.url) === parseYouTubeVideoId(item.media || item.url))
        || playing.url === (item.media || item.url);
    return sameMedia ? { ...item, song_name: playing.title, title: playing.title, Platform: playing.platform } : item;
}

async function loadSavedPlaylist(channel, playlist, cancelled = () => false, save = false) {
    return withPlaybackLock(channel, async () => {
        const upstream = await bastiGet(`/getallmedia/${encodeURIComponent(channel)}`);
        if (cancelled()) return false;
        const playing = promotedMyListByChannel.get(channel);
        if (save) musicLibrary.saveAndLoad(channel, playlist);
        else saveChannelMyList(channel, { items: playlist.items });
        // The new playlist owns the complete upcoming list, including old
        // loop entries and one-off uploads. Let the current song finish first.
        if (playing) retiredMyListSongs.add(playing);
        const current = songIdentity(upstream.media?.[0]);
        if (current) personalListWaitByChannel.set(channel, current);
        else personalListWaitByChannel.delete(channel);
        const mode = loadChannelMode(channel);
        mode.mode = 'mylist';
        saveChannelMode(channel, mode);
        io.to(`ch:${channel}`).emit('queue:update', { channel });
        return true;
    });
}

const playlistImporter = createPlaylistImporter({
    spawn,
    lookupVideo: lookupYouTubeVideo,
    onSave: (channel, playlist, cancelled) => loadSavedPlaylist(channel, playlist, cancelled, true),
    onChange: (channel, job) => io.to(`ch:${channel}`).emit('local:import:update', { channel, job })
});

app.post('/api/local/:channel/playlist-import', requireAuth, (req, res) => {
    if (!hasAccess(req.session.user, req.params.channel))
        return res.status(403).json({ error: 'Access denied.' });
    try {
        const job = playlistImporter.start(req.params.channel, req.body);
        res.status(202).json({ success: true, job });
    } catch (err) {
        res.status(err.status || 500).json({ error: err.message });
    }
});

app.get('/api/local/:channel/playlist-import', requireAuth, (req, res) => {
    if (!hasAccess(req.session.user, req.params.channel))
        return res.status(403).json({ error: 'Access denied.' });
    res.json({ job: playlistImporter.status(req.params.channel) });
});

app.delete('/api/local/:channel/playlist-import/:id', requireAuth, (req, res) => {
    if (!hasAccess(req.session.user, req.params.channel))
        return res.status(403).json({ error: 'Access denied.' });
    try {
        res.json({ success: true, job: playlistImporter.cancel(req.params.channel, req.params.id) });
    } catch (err) {
        res.status(err.status || 500).json({ error: err.message });
    }
});

app.get('/api/local/:channel/playlists', requireAuth, (req, res) => {
    if (!hasAccess(req.session.user, req.params.channel))
        return res.status(403).json({ error: 'Access denied.' });
    res.json({ playlists: musicLibrary.playlists(req.params.channel) });
});

app.post('/api/local/:channel/playlists/:id/load', requireAuth, async (req, res) => {
    const channel = req.params.channel;
    if (!hasAccess(req.session.user, channel))
        return res.status(403).json({ error: 'Access denied.' });
    const playlist = musicLibrary.playlist(channel, req.params.id);
    if (!playlist) return res.status(404).json({ error: 'Saved playlist not found.' });
    try {
        await loadSavedPlaylist(channel, playlist);
        res.json({ success: true, total: playlist.items.filter(item => !placeholderYouTubeVideoId(item.title || item.song_name)).length });
    } catch {
        res.status(502).json({ error: 'Could not load the playlist. Your music list was kept.' });
    }
});

app.delete('/api/local/:channel/playlists/:id', requireAuth, (req, res) => {
    const channel = req.params.channel;
    if (!hasAccess(req.session.user, channel))
        return res.status(403).json({ error: 'Access denied.' });
    if (!musicLibrary.removePlaylist(channel, req.params.id))
        return res.status(404).json({ error: 'Saved playlist not found.' });
    io.to(`ch:${channel}`).emit('local:library:update', { channel });
    res.json({ success: true });
});

function localFileEntry(channel, folder, name) {
    const parts = [channel, ...(folder ? [folder] : []), name];
    return { url: `/api/local-media/${parts.map(encodeURIComponent).join('/')}`,
        title: name, platform: 'local', addedAt: new Date().toISOString() };
}

async function queueLocalEntries(channel, entries, playNext) {
    return withPlaybackLock(channel, async () => {
        if (playNext) {
            const upstream = await bastiGet(`/getallmedia/${encodeURIComponent(channel)}`);
            const current = songIdentity(upstream.media?.[0]);
            if (current) personalListWaitByChannel.set(channel, current);
        }
        const data = loadChannelMyList(channel);
        if (playNext) data.items.unshift(...entries.map(entry => ({ ...entry, _playNext: true })));
        else data.items.push(...entries);
        saveChannelMyList(channel, data);
        io.to(`ch:${channel}`).emit('queue:update', { channel });
        return data.items.length;
    });
}

// A single saved MP3 goes next, even in Requests mode. Folder adds append.
app.post('/api/local/:channel/queue', requireAuth, async (req, res) => {
    const channel = req.params.channel;
    if (!hasAccess(req.session.user, channel))
        return res.status(403).json({ error: 'Access denied.' });
    const { folder = '', filename } = req.body;
    if (typeof folder !== 'string' || sanitisePath(folder) !== folder
        || (filename !== undefined && (typeof filename !== 'string' || !filename
            || sanitisePath(filename) !== filename || !filename.toLowerCase().endsWith('.mp3'))))
        return res.status(400).json({ error: 'Invalid folder or MP3 filename.' });
    try {
        let files = await listLocalFiles(channel, folder);
        if (filename !== undefined) files = files.filter(file => file.folder === folder && file.name === filename);
        if (files.length === 0) return res.status(404).json({ error: 'No MP3 files found.' });
        const entries = files.map(file => localFileEntry(channel, file.folder, file.name));
        const total = await queueLocalEntries(channel, entries, filename !== undefined);
        res.json({ success: true, added: files.length, total, playNext: filename !== undefined });
    } catch {
        res.status(502).json({ error: 'Could not queue the files. Please try again.' });
    }
});

function localMediaDir(channel, folder = '') {
    const dir = path.join(LOCAL_MEDIA_ROOT, sanitisePath(channel), sanitisePath(folder));
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

function sanitisePath(segment) {
    // Strip anything that isn't a safe filename character; collapse dots & slashes.
    // Returns '' for empty/blank input — callers must handle empty segments
    // (e.g. path.join already ignores empty strings).
    return String(segment || '')
        .replace(/\.\./g, '')
        .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
        .replace(/^\.+/, '')
        .trim();
}

// Multer storage: keep original filename (sanitised), organised by channel/folder.
const localUpload = multer({
    storage: multer.diskStorage({
        destination(req, file, cb) {
            const channel = sanitisePath(req.params.channel || '');
            const folder  = sanitisePath(req.params.folder || '');
            cb(null, localMediaDir(channel, folder));
        },
        filename(req, file, cb) {
            const ext = path.extname(file.originalname);
            const base = sanitisePath(path.basename(file.originalname, ext)) || 'Audio';
            const dir = localMediaDir(req.params.channel, req.params.folder || '');
            let filename = `${base}.mp3`;
            let suffix = 2;
            while (true) {
                try {
                    // Reserve the name before Multer opens its write stream.
                    // Equal filenames in a batch must not overwrite each other.
                    fs.closeSync(fs.openSync(path.join(dir, filename), 'wx'));
                    return cb(null, filename);
                } catch (err) {
                    if (err.code !== 'EEXIST') return cb(err);
                    filename = `${base} (${suffix++}).mp3`;
                }
            }
        }
    }),
    fileFilter(req, file, cb) {
        // Browser multipart filenames are UTF-8; Busboy's legacy default is
        // Latin-1. Recover their original spelling before saving or reporting.
        const decoded = Buffer.from(file.originalname, 'latin1').toString('utf8');
        if (!decoded.includes('\uFFFD')) file.originalname = decoded;
        const ext = path.extname(file.originalname).toLowerCase();
        const mime = (file.mimetype || '').toLowerCase();
        // Accept .mp3 extension OR any common MP3 MIME type (browsers/OSes vary).
        const validMime = ['audio/mpeg', 'audio/mp3', 'audio/x-mp3', 'audio/mpeg3', 'audio/x-mpeg'].includes(mime);
        if (ext !== '.mp3' && !validMime) {
            return cb(new Error('Only MP3 files are allowed.'));
        }
        cb(null, true);
    },
    limits: { fileSize: 50 * 1024 * 1024 }  // 50 MB per file
});

// List folders for a channel
app.get('/api/local/:channel/folders', requireAuth, (req, res) => {
    if (!hasAccess(req.session.user, req.params.channel))
        return res.status(403).json({ error: 'Access denied.' });
    try {
        const base = localMediaDir(req.params.channel);
        const entries = fs.readdirSync(base, { withFileTypes: true });
        const folders = entries.filter(e => e.isDirectory() && !e.name.startsWith('.')).map(e => e.name).sort();
        res.json({ folders });
    } catch (e) {
        res.status(500).json({ error: 'Could not list folders.' });
    }
});

// Create a folder
app.post('/api/local/:channel/folders', requireAuth, (req, res) => {
    if (!hasAccess(req.session.user, req.params.channel))
        return res.status(403).json({ error: 'Access denied.' });
    const name = sanitisePath(String(req.body?.name || '').trim());
    if (!name) return res.status(400).json({ error: 'Folder name required.' });
    try {
        localMediaDir(req.params.channel, name);
        res.json({ success: true, folder: name });
    } catch (e) {
        res.status(500).json({ error: 'Could not create folder.' });
    }
});

// Delete a folder (and all files inside)
app.delete('/api/local/:channel/folders/:folder', requireAuth, (req, res) => {
    if (!hasAccess(req.session.user, req.params.channel))
        return res.status(403).json({ error: 'Access denied.' });
    try {
        const dir = localMediaDir(req.params.channel, req.params.folder);
        fs.rmSync(dir, { recursive: true, force: true });
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ error: 'Could not delete folder.' });
    }
});

// List files (optionally scoped to a folder)
app.get('/api/local/:channel/files', requireAuth, (req, res) => {
    if (!hasAccess(req.session.user, req.params.channel))
        return res.status(403).json({ error: 'Access denied.' });
    listLocalFiles(req.params.channel, '').then(files => res.json({ files }))
        .catch(() => res.status(500).json({ error: 'Could not list files.' }));
});

app.get('/api/local/:channel/files/:folder', requireAuth, (req, res) => {
    if (!hasAccess(req.session.user, req.params.channel))
        return res.status(403).json({ error: 'Access denied.' });
    listLocalFiles(req.params.channel, req.params.folder).then(files => res.json({ files }))
        .catch(() => res.status(500).json({ error: 'Could not list files.' }));
});

async function listLocalFiles(channel, folder) {
    const base  = localMediaDir(channel, folder);
    const files = [];
    // Walk the folder (non-recursive for the specified folder; when folder=''
    // we walk the base dir AND one level of subdirectories).
    if (!folder) {
        // Show files in root AND in each subfolder
        const entries = fs.readdirSync(base, { withFileTypes: true });
        for (const e of entries) {
            if (e.isDirectory() && !e.name.startsWith('.')) {
                const subDir = path.join(base, e.name);
                const subs = fs.readdirSync(subDir, { withFileTypes: true });
                for (const s of subs) {
                    if (s.isFile() && s.name.toLowerCase().endsWith('.mp3')) {
                        files.push({ name: s.name, folder: e.name, path: `${e.name}/${s.name}` });
                    }
                }
            } else if (e.isFile() && e.name.toLowerCase().endsWith('.mp3')) {
                files.push({ name: e.name, folder: '', path: e.name });
            }
        }
    } else {
        const entries = fs.readdirSync(base, { withFileTypes: true });
        for (const e of entries) {
            if (e.isFile() && e.name.toLowerCase().endsWith('.mp3')) {
                files.push({ name: e.name, folder, path: `${folder}/${e.name}` });
            }
        }
    }
    return files.sort((a, b) => a.name.localeCompare(b.name));
}

// Uploads are saved and inserted immediately after the currently playing song.
app.post('/api/local/:channel/upload', requireAuth, uploadLocalFilesEndpoint);
app.post('/api/local/:channel/upload/:folder', requireAuth, uploadLocalFilesEndpoint);

function uploadLocalFilesEndpoint(req, res) {
    const channel = req.params.channel;
    if (!hasAccess(req.session.user, channel))
        return res.status(403).json({ error: 'Access denied.' });
    const folder = req.params.folder || '';
    if (sanitisePath(folder) !== folder)
        return res.status(400).json({ error: 'Invalid folder.' });
    localUpload.array('files', 20)(req, res, async err => {
        if (err) return res.status(400).json({ error: String(err.message || err) });
        const files = req.files || [];
        if (!files.length) return res.status(400).json({ error: 'Select an MP3 file to upload.' });
        const saved = [];
        const warnings = [];
        for (const file of files) {
            try {
                await normalizeAudioFile(file.path);
                saved.push(localFileEntry(channel, folder, file.filename));
            } catch {
                fs.rmSync(file.path, { force: true });
                warnings.push(`${file.originalname} could not be read as audio.`);
            }
        }
        if (!saved.length) return res.status(422).json({ error: warnings.join(' ') });
        io.to(`ch:${channel}`).emit('local:library:update', { channel });
        try {
            await queueLocalEntries(channel, saved, true);
            res.json({ success: true, uploaded: saved.length, queued: saved.length, warnings });
        } catch {
            res.status(502).json({ error: 'Files were saved, but could not be queued. Use Play next to try again.', uploaded: saved.length });
        }
    });
}

// Re-encodes an uploaded MP3 in place to a consistent loudness target (see
// LOUDNORM_FILTER) so local uploads sound the same volume as YouTube tracks
// and each other. Runs once at upload time (not per-play), so Range/seek
// support on playback is unaffected.
function normalizeAudioFile(filePath) {
    return new Promise((resolve, reject) => {
        const tmpPath = `${filePath}.norm.tmp.mp3`;
        const ff = spawn('ffmpeg', [
            '-y',
            '-i', filePath,
            '-af', LOUDNORM_FILTER,
            '-b:a', '192k',
            tmpPath
        ], { stdio: ['ignore', 'ignore', 'pipe'] });

        let stderrTail = '';
        ff.stderr.on('data', chunk => {
            stderrTail = (stderrTail + chunk.toString()).slice(-2000);
        });
        ff.on('error', reject);
        ff.on('close', code => {
            if (code !== 0) {
                fs.rm(tmpPath, { force: true }, () => {});
                return reject(new Error(stderrTail.trim() || `ffmpeg exited ${code}`));
            }
            fs.rename(tmpPath, filePath, err => err ? reject(err) : resolve());
        });
    });
}

// Delete a single file
app.delete('/api/local/:channel/files/:folder/:filename', requireAuth, (req, res) => {
    deleteLocalFileEndpoint(req, res);
});
app.delete('/api/local/:channel/files/:filename', requireAuth, (req, res) => {
    deleteLocalFileEndpoint(req, res);
});

function deleteLocalFileEndpoint(req, res) {
    if (!hasAccess(req.session.user, req.params.channel))
        return res.status(403).json({ error: 'Access denied.' });
    try {
        const folder   = sanitisePath(req.params.folder || '');
        const filename = sanitisePath(req.params.filename || '');
        const dir      = localMediaDir(req.params.channel, folder);
        const filePath = path.join(dir, filename);
        if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'File not found.' });
        // Safety: ensure the resolved path is still inside our media tree.
        if (!filePath.startsWith(localMediaDir(req.params.channel))) {
            return res.status(400).json({ error: 'Invalid path.' });
        }
        fs.unlinkSync(filePath);
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ error: 'Could not delete file.' });
    }
}

// Serve a local MP3 file for playback (no auth — used by the overlay/OBS).
app.get('/api/local-media/:channel/:folder/:filename', (req, res) => {
    serveLocalFile(req, res);
});
app.get('/api/local-media/:channel/:filename', (req, res) => {
    serveLocalFile(req, res);
});

function serveLocalFile(req, res) {
    try {
        const folder   = sanitisePath(req.params.folder || '');
        const filename = sanitisePath(req.params.filename || '');
        const dir      = localMediaDir(req.params.channel, folder);
        const filePath = path.join(dir, filename);
        if (!filePath.startsWith(localMediaDir(req.params.channel))) {
            return res.status(400).json({ error: 'Invalid path.' });
        }
        if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'File not found.' });
        res.setHeader('Content-Type', 'audio/mpeg');
        res.setHeader('Accept-Ranges', 'bytes');
        res.sendFile(filePath);
    } catch (e) {
        res.status(500).json({ error: 'Could not serve file.' });
    }
}

// Push a local MP3 to play NOW — inserts it at the front of the Basti queue
// as an owner song and removes whatever was already playing so it starts instantly.
app.post('/api/local/:channel/play/:folder/:filename', requireAuth, async (req, res) => {
    playLocalFileNow(req, res);
});
app.post('/api/local/:channel/play/:filename', requireAuth, async (req, res) => {
    playLocalFileNow(req, res);
});

async function playLocalFileNow(req, res) {
    const ch = req.params.channel;
    if (!hasAccess(req.session.user, ch))
        return res.status(403).json({ error: 'Access denied.' });

    return withPlaybackLock(ch, async () => {
        try {
            const folder   = sanitisePath(req.params.folder || '');
            const filename = sanitisePath(req.params.filename || '');
            const dir      = localMediaDir(ch, folder);
            const filePath = path.join(dir, filename);

            if (!filePath.startsWith(localMediaDir(ch)))
                return res.status(400).json({ error: 'Invalid path.' });
            if (!fs.existsSync(filePath))
                return res.status(404).json({ error: 'File not found.' });

            // Build a URL the overlay can fetch (localhost from the server's perspective,
            // but the overlay runs in the browser — use a relative URL).
            const mediaUrl = folder
                ? `/api/local-media/${encodeURIComponent(ch)}/${encodeURIComponent(folder)}/${encodeURIComponent(filename)}`
                : `/api/local-media/${encodeURIComponent(ch)}/${encodeURIComponent(filename)}`;

            const entry = { url: mediaUrl, title: filename, platform: 'local', _playNext: true };

            // Remove the currently-playing item first so the new one plays immediately.
            try { await bastiPost(`/removemedia/${encodeURIComponent(ch)}/0`); } catch {}

            // Push the local song to the front of Basti.
            await pushOwnerSongToBasti(ch, entry);
            playbackByChannel.delete(ch);
            promotedMyListByChannel.set(ch, entry);
            personalListWaitByChannel.delete(ch);

            io.to(`ch:${ch}`).emit('queue:update', { channel: ch });
            res.json({ success: true, url: mediaUrl });
        } catch (e) {
            console.error('playLocalFileNow failed:', e.message || e);
            res.status(500).json({ error: 'Could not play file.' });
        }
    });
}

// Express's default 404/error pages are HTML. API callers always need JSON,
// including malformed requests and paths from mismatched frontend versions.
app.use('/api', (_req, res) => res.status(404).json({ code: 'API_NOT_FOUND', error: 'The app API endpoint was not found. Update and restart the server, then reload the page.' }));
app.use('/api', (err, _req, res, next) => {
    if (res.headersSent) return next(err);
    const status = Number.isInteger(err.status) && err.status >= 400 && err.status < 600 ? err.status : 500;
    const invalidJson = err.type === 'entity.parse.failed';
    res.status(status).json({ code: invalidJson ? 'INVALID_JSON' : 'API_ERROR',
        error: invalidJson ? 'The request body is not valid JSON.' : 'The app server could not complete this request.' });
});

// ── Socket.io ─────────────────────────────────────────────────────────────────

io.on('connection', socket => {
    const joinedChannels = new Set();

    socket.on('join:channel', ch => {
        if (typeof ch !== 'string') return;
        const channel = ch.trim();
        if (!channel || joinedChannels.has(channel)) return;

        joinedChannels.add(channel);
        socket.join(`ch:${channel}`);
        const playback = playbackClock.snapshot(channel);
        if (playback) socket.emit('playback:sync', playback);
        incrementSubscriberCount(channel);
        connectUpstreamChannel(channel);
    });

    socket.on('leave:channel', ch => {
        if (typeof ch !== 'string') return;
        const channel = ch.trim();
        if (!channel || !joinedChannels.has(channel)) return;

        joinedChannels.delete(channel);
        socket.leave(`ch:${channel}`);
        decrementSubscriberCount(channel);
        if (getSubscriberCount(channel) <= 0) {
            disconnectUpstream(channel);
            stopPollingChannel(channel);
            lastMediaSignatureByChannel.delete(channel);
        }
    });

    socket.on('disconnect', () => {
        for (const channel of joinedChannels) {
            decrementSubscriberCount(channel);
            if (getSubscriberCount(channel) <= 0) {
                disconnectUpstream(channel);
                stopPollingChannel(channel);
                lastMediaSignatureByChannel.delete(channel);
            }
        }
    });
});

// ── Start ─────────────────────────────────────────────────────────────────────

const PORT = parseInt(process.env.PORT, 10) || 3000;
server.listen(PORT, () => {
    console.log(`Mediashare running on http://localhost:${PORT}`);
    if (BASTI_POLLING_ONLY) {
        console.log('Upstream sync mode: polling-only');
    }
});
