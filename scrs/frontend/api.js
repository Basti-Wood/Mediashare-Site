'use strict';

async function readApiJson(response) {
    try {
        const data = await response.json();
        if (data && typeof data === 'object') return data;
    } catch {}
    const status = response.status || 'unknown';
    let message = `The app API returned a web page or invalid JSON (HTTP ${status}). Reload the page and check the reverse proxy.`;
    if (response.status === 401 || response.status === 403)
        message = `Access to the app API was blocked (HTTP ${status}). Sign in again or check the proxy access rules.`;
    else if (response.status === 404)
        message = 'The app API endpoint was not found (HTTP 404). Update and restart the server, then reload the page.';
    else if (response.status >= 500)
        message = `The app server is unavailable (HTTP ${status}). Retry shortly or check the server and reverse proxy.`;
    const error = new Error(message);
    error.code = 'API_RESPONSE_INVALID';
    throw error;
}
