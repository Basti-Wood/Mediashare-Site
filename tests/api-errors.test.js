'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createTestServer } = require('./helpers/server');

test('unknown API routes return JSON rather than an Express HTML error page', async t => {
    const h = await createTestServer();
    t.after(() => h.close());
    const response = await fetch(h.base + '/api/missing-player-endpoint');
    assert.equal(response.status, 404);
    assert.match(response.headers.get('content-type'), /application\/json/);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal((await response.json()).code, 'API_NOT_FOUND');
});

test('malformed JSON in an API request returns a readable JSON error without echoing credentials', async t => {
    const h = await createTestServer();
    t.after(() => h.close());
    const response = await fetch(h.base + '/api/auth/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"password":"do-not-echo",'
    });
    assert.equal(response.status, 400);
    const body = await response.text();
    assert.equal(JSON.parse(body).code, 'INVALID_JSON');
    assert.equal(body.includes('do-not-echo'), false);
});
