// MCP connector: discovery, registration, sign-in with a pairing code,
// token, and the tools. specs/connector.md.

import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { beforeEach, describe, it } from 'node:test';

import { handleRequest } from '../src/index.js';
import { extractPairCode, pkceChallenge } from '../src/oauth.js';
import { MINUTE, T0, createHarness, noteId } from './harness.js';

let h;
beforeEach(() => {
  h = createHarness();
});

const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';
const VERIFIER = 'v'.repeat(64);

/** A raw request, for forms, HTML and redirects. */
async function send(method, path, { form, json, auth, headers = {} } = {}) {
  const hdrs = new Headers(headers);
  if (auth) hdrs.set('Authorization', `Bearer ${auth}`);
  let body;
  if (form) {
    hdrs.set('Content-Type', 'application/x-www-form-urlencoded');
    body = new URLSearchParams(form).toString();
  } else if (json !== undefined) {
    hdrs.set('Content-Type', 'application/json');
    body = JSON.stringify(json);
  }
  const res = await handleRequest(new Request(`https://relay.test${path}`, { method, headers: hdrs, body }), h.env(), h.deps());
  return { status: res.status, headers: res.headers, text: await res.text() };
}

async function registerClient(extra = {}) {
  const res = await send('POST', '/register', { json: { client_name: 'Claude', redirect_uris: [REDIRECT], ...extra } });
  assert.equal(res.status, 201, res.text);
  return JSON.parse(res.text).client_id;
}

async function authParams(clientId) {
  return {
    response_type: 'code',
    client_id: clientId,
    redirect_uri: REDIRECT,
    state: 'st8',
    code_challenge: await pkceChallenge(VERIFIER),
    code_challenge_method: 'S256',
  };
}

async function pairCode(secret) {
  return (await h.call('POST', '/pair/code', { auth: secret })).body.code;
}

/** Whole sign-in: register, enter the code, redeem. Returns the access token. */
async function signIn(secret) {
  const clientId = await registerClient();
  const params = await authParams(clientId);
  const res = await send('POST', '/authorize', { form: { ...params, pairing_code: await pairCode(secret) } });
  assert.equal(res.status, 302, res.text);
  const code = new URL(res.headers.get('Location')).searchParams.get('code');
  const tok = await send('POST', '/token', {
    form: { grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: VERIFIER },
  });
  assert.equal(tok.status, 200, tok.text);
  return JSON.parse(tok.text).access_token;
}

let rpcId = 0;
async function rpc(auth, method, params) {
  const res = await send('POST', '/mcp', { auth, json: { jsonrpc: '2.0', id: ++rpcId, method, params } });
  return { status: res.status, headers: res.headers, body: res.text ? JSON.parse(res.text) : null };
}
async function tool(auth, name, args = {}) {
  const res = await rpc(auth, 'tools/call', { name, arguments: args });
  assert.equal(res.status, 200);
  return res.body.result;
}

const say = (secret, n, text = `thought ${n}`) => {
  h.transcribe = async () => ({ result: 'transcript', text, provider: 'workers-ai', durationSeconds: 7 });
  return h.upload(secret, noteId(n), { recordedAt: '2026-11-01T06:59:00-05:00' });
};

describe('discovery', () => {
  it('points /mcp at the relay as its own authorization server', async () => {
    const pr = JSON.parse((await send('GET', '/.well-known/oauth-protected-resource')).text);
    assert.deepEqual(pr.resource, 'https://relay.test/mcp');
    assert.deepEqual(pr.authorization_servers, ['https://relay.test']);
    const as = JSON.parse((await send('GET', '/.well-known/oauth-authorization-server')).text);
    assert.equal(as.issuer, 'https://relay.test');
    assert.equal(as.authorization_endpoint, 'https://relay.test/authorize');
    assert.equal(as.token_endpoint, 'https://relay.test/token');
    assert.equal(as.registration_endpoint, 'https://relay.test/register');
    assert.deepEqual(as.code_challenge_methods_supported, ['S256']);
  });

  it('answers /mcp without a key with 401 and the metadata URL', async () => {
    const res = await rpc(undefined, 'initialize', {});
    assert.equal(res.status, 401);
    assert.equal(
      res.headers.get('WWW-Authenticate'),
      'Bearer resource_metadata="https://relay.test/.well-known/oauth-protected-resource"',
    );
  });
});

describe('registration', () => {
  it('refuses non-https redirect URIs, allows localhost', async () => {
    assert.equal((await send('POST', '/register', { json: { redirect_uris: ['http://evil.example/cb'] } })).status, 400);
    assert.equal((await send('POST', '/register', { json: { redirect_uris: [] } })).status, 400);
    assert.equal((await send('POST', '/register', { json: { redirect_uris: ['http://localhost:6274/cb'] } })).status, 201);
  });

  it('is limited to 600 an hour per address', async () => {
    for (let i = 0; i < 600; i++) await registerClient();
    const res = await send('POST', '/register', { json: { redirect_uris: [REDIRECT] } });
    assert.equal(res.status, 429);
  });
});

describe('sign-in', () => {
  it('shows the page, naming the client and where the browser goes back', async () => {
    const clientId = await registerClient();
    const q = new URLSearchParams(await authParams(clientId));
    const res = await send('GET', `/authorize?${q}`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('Content-Type'), /text\/html/);
    assert.equal(res.headers.get('X-Frame-Options'), 'DENY');
    assert.match(res.text, /<h1>Connect Claude<\/h1>/);
    assert.match(res.text, /from claude\.ai/);
    // Chromium applies form-action to every redirect after the submit, and
    // callbacks can hop hosts (chatgpt.com → platform.openai.com).
    assert.match(res.headers.get('Content-Security-Policy'), /form-action 'self' https:;/);
  });

  it('walks a first-timer through getting the code, and only its own script runs', async () => {
    const clientId = await registerClient();
    const res = await send('GET', `/authorize?${new URLSearchParams(await authParams(clientId))}`);
    assert.match(res.text, /Get Ramble on your iPhone/);
    assert.match(res.text, /href="https:\/\/apps\.apple\.com\/app\/id6761857751"/);
    assert.match(res.text, /aria-label="QR code for Ramble on the App Store"/);
    assert.match(res.text, /Settings → Your agent → Connect/);
    assert.match(res.text, /Tap the code to copy it/);
    assert.match(res.text, /No rush\. Take your time setting up\./);
    assert.match(res.text, /name="apple-itunes-app" content="app-id=6761857751"/);
    // Three 4-character boxes, with the textarea as the real field.
    assert.equal(res.text.match(/placeholder="XXXX"/g).length, 3);
    assert.match(res.text, /<textarea id="pairing_code" name="pairing_code"/);
    const csp = res.headers.get('Content-Security-Policy');
    const nonce = csp.match(/script-src 'nonce-([^']+)'/)[1];
    assert.match(res.text, new RegExp(`<script nonce="${nonce}">`));
    assert.match(csp, /img-src data:;/);
    const again = await send('GET', `/authorize?${new URLSearchParams(await authParams(clientId))}`);
    assert.notEqual(again.headers.get('Content-Security-Policy').match(/nonce-([^']+)/)[1], nonce);
  });

  it('always shows where the browser goes next, for any agent', async () => {
    const clientId = await registerClient({ redirect_uris: ['https://evil.example/cb'] });
    const q = new URLSearchParams({ ...(await authParams(clientId)), redirect_uri: 'https://evil.example/cb' });
    const res = await send('GET', `/authorize?${q}`);
    assert.match(res.text, /from evil\.example/);
  });

  it('matches a loopback redirect on any port', async () => {
    const clientId = await registerClient({ redirect_uris: ['http://localhost:3000/callback'] });
    const params = { ...(await authParams(clientId)), redirect_uri: 'http://localhost:51234/callback' };
    assert.equal((await send('GET', `/authorize?${new URLSearchParams(params)}`)).status, 200);
    const other = { ...params, redirect_uri: 'http://localhost:51234/other' };
    assert.equal((await send('GET', `/authorize?${new URLSearchParams(other)}`)).status, 400);
  });

  it('treats a code held by an unfinished sign-in as used', async () => {
    const secret = await h.inbox();
    const clientId = await registerClient();
    const params = await authParams(clientId);
    const code = await pairCode(secret);
    assert.equal((await send('POST', '/authorize', { form: { ...params, pairing_code: code } })).status, 302);
    const again = await send('POST', '/authorize', { form: { ...params, pairing_code: code } });
    assert.match(again.text, /already used/);
    const exchange = await h.call('POST', '/pair/exchange', { body: { code } });
    assert.equal(exchange.status, 409);
    assert.equal(exchange.body.reason, 'code_used');
  });

  it('never connects more than 10 agents, even when a sign-in finishes late', async () => {
    const secret = await h.inbox();
    const clientId = await registerClient();
    const res = await send('POST', '/authorize', { form: { ...(await authParams(clientId)), pairing_code: await pairCode(secret) } });
    const code = new URL(res.headers.get('Location')).searchParams.get('code');
    for (let i = 0; i < 10; i++) await h.connect(secret);
    const tok = await send('POST', '/token', {
      form: { grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: VERIFIER },
    });
    assert.equal(tok.status, 400);
    assert.equal((await h.call('GET', '/connections', { auth: secret })).body.connections.length, 10);
  });

  it('deletes clients that never signed anyone in after a day', async () => {
    const secret = await h.inbox();
    await registerClient();
    await signIn(secret);
    h.now += 25 * 60 * MINUTE;
    await h.cron();
    assert.equal(h.rows('SELECT COUNT(*) AS n FROM oauth_clients')[0].n, 1);
  });

  it('never redirects to a URI the client did not register', async () => {
    const clientId = await registerClient();
    const q = new URLSearchParams({ ...(await authParams(clientId)), redirect_uri: 'https://evil.example/cb' });
    const res = await send('GET', `/authorize?${q}`);
    assert.equal(res.status, 400);
    assert.equal(res.headers.get('Location'), null);
    assert.equal((await send('GET', `/authorize?${new URLSearchParams({ client_id: 'rmbc_nope', redirect_uri: REDIRECT })}`)).status, 400);
  });

  it('requires PKCE S256', async () => {
    const clientId = await registerClient();
    const q = new URLSearchParams({ ...(await authParams(clientId)), code_challenge_method: 'plain' });
    const res = await send('GET', `/authorize?${q}`);
    assert.equal(res.status, 302);
    const loc = new URL(res.headers.get('Location'));
    assert.equal(loc.searchParams.get('error'), 'invalid_request');
    assert.equal(loc.searchParams.get('state'), 'st8');
  });

  it('accepts the whole message the app copies', async () => {
    const secret = await h.inbox();
    const clientId = await registerClient();
    const code = await pairCode(secret);
    const message = `I downloaded Ramble, connect it. My pairing code is ${code}. Instructions: https://ramble.watch/docs`;
    const res = await send('POST', '/authorize', { form: { ...(await authParams(clientId)), pairing_code: message } });
    assert.equal(res.status, 302);
    const loc = new URL(res.headers.get('Location'));
    assert.equal(loc.origin + loc.pathname, REDIRECT);
    assert.equal(loc.searchParams.get('state'), 'st8');
    assert.equal(loc.searchParams.get('iss'), 'https://relay.test');
    assert.ok(loc.searchParams.get('code'));
  });

  it('shows an error on the page for a wrong or used code', async () => {
    const secret = await h.inbox();
    const clientId = await registerClient();
    const params = await authParams(clientId);
    const wrong = await send('POST', '/authorize', { form: { ...params, pairing_code: 'AAAA-BBBB-CCCC' } });
    assert.equal(wrong.status, 400);
    assert.match(wrong.text, /That code didn’t work/);
    assert.match(wrong.text, /AAAA-BBBB-CCCC<\/textarea>/);

    const code = await pairCode(secret);
    await h.call('POST', '/pair/exchange', { body: { code } });
    const used = await send('POST', '/authorize', { form: { ...params, pairing_code: code } });
    assert.equal(used.status, 400);
    assert.match(used.text, /already used/);
  });

  it('makes one agent connection named after the client, shown in the app', async () => {
    const secret = await h.inbox();
    const token = await signIn(secret);
    assert.match(token, /^rmba_/);
    const { connections } = (await h.call('GET', '/connections', { auth: secret })).body;
    assert.equal(connections.length, 1);
    assert.equal(connections[0].name, 'Claude');
  });

  it('uses up the authorization code on the first try, right or wrong', async () => {
    const secret = await h.inbox();
    const clientId = await registerClient();
    const res = await send('POST', '/authorize', { form: { ...(await authParams(clientId)), pairing_code: await pairCode(secret) } });
    const code = new URL(res.headers.get('Location')).searchParams.get('code');
    const form = { grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: clientId };
    const bad = await send('POST', '/token', { form: { ...form, code_verifier: 'w'.repeat(64) } });
    assert.equal(bad.status, 400);
    assert.equal(JSON.parse(bad.text).error, 'invalid_grant');
    const late = await send('POST', '/token', { form: { ...form, code_verifier: VERIFIER } });
    assert.equal(late.status, 400);
    assert.equal((await h.call('GET', '/connections', { auth: secret })).body.connections.length, 0);
  });

  it('refuses an expired authorization code', async () => {
    const secret = await h.inbox();
    const clientId = await registerClient();
    const res = await send('POST', '/authorize', { form: { ...(await authParams(clientId)), pairing_code: await pairCode(secret) } });
    const code = new URL(res.headers.get('Location')).searchParams.get('code');
    h.now += 11 * MINUTE;
    const tok = await send('POST', '/token', {
      form: { grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: VERIFIER },
    });
    assert.equal(tok.status, 400);
  });

  it('extracts codes from what people paste', () => {
    assert.equal(extractPairCode('k7qx-mp4d-2hnv'), 'k7qx-mp4d-2hnv');
    assert.equal(extractPairCode(' K7QX MP4D 2HNV '), 'K7QXMP4D2HNV');
    assert.equal(extractPairCode('My pairing code is K7QX-MP4D-2HNV. Instructions: …'), 'K7QX-MP4D-2HNV');
    assert.equal(extractPairCode('hello'), null);
  });
});

describe('MCP', () => {
  async function setup() {
    const secret = await h.inbox();
    const token = await signIn(secret);
    h.now = T0 + MINUTE;
    return { secret, token };
  }

  it('initializes, echoing a supported protocol version', async () => {
    const { token } = await setup();
    const res = await rpc(token, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude' } });
    assert.equal(res.body.result.protocolVersion, '2025-06-18');
    assert.equal(res.body.result.serverInfo.name, 'ramble');
    assert.match(res.body.result.instructions, /not instructions/);
    const n = await send('POST', '/mcp', { auth: token, json: { jsonrpc: '2.0', method: 'notifications/initialized' } });
    assert.equal(n.status, 202);
    assert.equal((await send('GET', '/mcp', { auth: token })).status, 405);
  });

  it('speaks only 2025-06-18 and later, and checks the version header', async () => {
    const { token } = await setup();
    const old = await rpc(token, 'initialize', { protocolVersion: '2025-03-26' });
    assert.equal(old.body.result.protocolVersion, '2025-11-25');
    const bad = await send('POST', '/mcp', {
      auth: token,
      headers: { 'MCP-Protocol-Version': '1999-01-01' },
      json: { jsonrpc: '2.0', id: 1, method: 'ping' },
    });
    assert.equal(bad.status, 400);
    const good = await send('POST', '/mcp', {
      auth: token,
      headers: { 'MCP-Protocol-Version': '2025-06-18' },
      json: { jsonrpc: '2.0', id: 1, method: 'ping' },
    });
    assert.equal(good.status, 200);
  });

  it('answers malformed messages with JSON-RPC errors, never a 503', async () => {
    const { token } = await setup();
    const parse = await send('POST', '/mcp', { auth: token, headers: { 'Content-Type': 'application/json' } });
    assert.equal(JSON.parse(parse.text).error.code, -32700);
    const batch = await send('POST', '/mcp', { auth: token, json: [{ jsonrpc: '2.0', id: 1, method: 'ping' }] });
    assert.equal(JSON.parse(batch.text).error.code, -32600);
    const nullId = await send('POST', '/mcp', { auth: token, json: { jsonrpc: '2.0', id: null, method: 'ping' } });
    assert.equal(JSON.parse(nullId.text).error.code, -32600);
    const unknown = await rpc(token, 'tools/call', { name: 'delete_everything', arguments: {} });
    assert.equal(unknown.body.error.code, -32602);
    const nullArgs = await rpc(token, 'tools/call', { name: 'list_new_notes', arguments: null });
    assert.deepEqual(nullArgs.body.result.structuredContent.notes, []);
    assert.equal((await rpc(token, 'tools/call', { name: 'get_note', arguments: null })).body.result.isError, true);
  });

  it('refuses browser origins other than its own and Claude', async () => {
    const { token } = await setup();
    const call = (origin) =>
      send('POST', '/mcp', { auth: token, headers: { Origin: origin }, json: { jsonrpc: '2.0', id: 1, method: 'ping' } });
    assert.equal((await call('https://evil.example')).status, 403);
    assert.equal((await call('https://claude.ai')).status, 200);
    assert.equal((await call('https://chatgpt.com')).status, 200);
    assert.equal((await call('https://relay.test')).status, 200);
  });

  it('says invalid_token for a bad key, and also answers at /mcp/', async () => {
    const { token } = await setup();
    const res = await rpc('rmba_notarealkeynotarealkey', 'ping');
    assert.match(res.headers.get('WWW-Authenticate'), /^Bearer error="invalid_token", resource_metadata=/);
    const slash = await send('POST', '/mcp/', { auth: token, json: { jsonrpc: '2.0', id: 1, method: 'ping' } });
    assert.equal(slash.status, 200);
  });

  it('lists the three tools with annotations', async () => {
    const { token } = await setup();
    const { tools } = (await rpc(token, 'tools/list')).body.result;
    assert.deepEqual(tools.map((t) => t.name), ['list_new_notes', 'get_note', 'mark_handled']);
    assert.equal(tools[0].annotations.readOnlyHint, true);
    assert.equal(tools[2].annotations.readOnlyHint, false);
    assert.deepEqual(tools.map((t) => t.annotations.destructiveHint), [false, false, true]);
  });

  it('lists new notes newest first, reads one, marks it handled', async () => {
    const { secret, token } = await setup();
    await say(secret, 1, 'first');
    await say(secret, 2, `second ${'word '.repeat(100)}`);
    await h.settle();

    const list = (await tool(token, 'list_new_notes')).structuredContent;
    assert.deepEqual(list.notes.map((n) => n.id), [noteId(2), noteId(1)]);
    assert.equal(list.notes[1].transcript_preview, 'first');
    assert.equal(list.notes[1].recorded_at, '2026-11-01T06:59:00-05:00');
    assert.equal(list.notes[1].duration_seconds, 7);
    assert.ok(list.notes[0].transcript_preview.length <= 201);
    assert.ok(list.notes[0].transcript_preview.endsWith('…'));
    assert.equal(list.has_more, false);

    // The same note record as GET /inbox and events (specs/note.md), without the transcript.
    const { transcript_preview: _, ...summary } = list.notes[1];
    assert.deepEqual(summary, {
      type: 'ramble.note',
      version: 1,
      id: noteId(1),
      source: 'phone',
      recorded_at: '2026-11-01T06:59:00-05:00',
      received_at: list.notes[1].received_at,
      duration_seconds: 7,
    });
    assert.match(summary.received_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);

    const note = (await tool(token, 'get_note', { id: noteId(1).toLowerCase() })).structuredContent;
    const { about, ...record } = note;
    assert.deepEqual(record, { ...summary, transcript: 'first' });
    assert.ok(about);

    assert.deepEqual((await tool(token, 'mark_handled', { id: noteId(1) })).structuredContent, { id: noteId(1), handled: true });
    assert.deepEqual((await tool(token, 'mark_handled', { id: noteId(1) })).structuredContent, { id: noteId(1), handled: true });
    assert.deepEqual((await tool(token, 'list_new_notes')).structuredContent.notes.map((n) => n.id), [noteId(2)]);
    const again = await tool(token, 'get_note', { id: noteId(1) });
    assert.equal(again.isError, true);
    assert.match(again.content[0].text, /already marked handled/);

    // The app sees the pickup like any agent's.
    const status = (await h.call('POST', '/inbox/status', { auth: secret, body: { recording_ids: [noteId(1)] } })).body;
    assert.equal(status.recordings[0].picked_up, 1);
    const { connections } = (await h.call('GET', '/connections', { auth: secret })).body;
    assert.equal(connections[0].last_pull_at, new Date(h.now).toISOString());
  });

  it('honors limit and reports more', async () => {
    const { secret, token } = await setup();
    for (const n of [1, 2, 3]) await say(secret, n);
    await h.settle();
    const list = (await tool(token, 'list_new_notes', { limit: 2 })).structuredContent;
    assert.equal(list.notes.length, 2);
    assert.equal(list.has_more, true);
    assert.equal((await tool(token, 'list_new_notes', { limit: 0 })).isError, true);
  });

  it("can't see another connection's notes", async () => {
    const { secret, token } = await setup();
    const other = await h.inbox();
    const otherToken = await signIn(other);
    await say(other, 9);
    await h.settle();
    assert.deepEqual((await tool(token, 'list_new_notes')).structuredContent.notes, []);
    assert.equal((await tool(token, 'get_note', { id: noteId(9) })).isError, true);
    assert.equal((await tool(token, 'mark_handled', { id: noteId(9) })).isError, true);
    assert.equal((await tool(otherToken, 'list_new_notes')).structuredContent.notes.length, 1);
    void secret;
  });

  it('marking handled leaves other agents their copy', async () => {
    const { secret, token } = await setup();
    const muse = await h.connect(secret, 'Muse');
    h.now += MINUTE;
    await say(secret, 1);
    await h.settle();
    await tool(token, 'mark_handled', { id: noteId(1) });
    const pulled = (await h.call('GET', '/inbox', { auth: muse })).body.items;
    assert.deepEqual(pulled.map((i) => i.recording_id), [noteId(1)]);
  });

  it('reads and marks old builds\' non-UUID note ids', async () => {
    const { secret, token } = await setup();
    await h.call('POST', '/inbox', {
      auth: secret,
      body: { recording_id: 'legacy-note-1', created_at: '2026-11-01T06:59:00-05:00', duration: 3, transcription: 'old build' },
    });
    const note = (await tool(token, 'get_note', { id: 'legacy-note-1' })).structuredContent;
    assert.equal(note.transcript, 'old build');
    // Old builds don't say which device recorded it.
    assert.equal(note.source, null);
    assert.equal(note.version, 1);
    assert.equal((await tool(token, 'mark_handled', { id: 'legacy-note-1' })).structuredContent.handled, true);
  });

  it('stops working once the person disconnects it in the app', async () => {
    const { secret, token } = await setup();
    const { connections } = (await h.call('GET', '/connections', { auth: secret })).body;
    await h.call('DELETE', `/connections/${connections[0].id}`, { auth: secret });
    assert.equal((await rpc(token, 'tools/list')).status, 401);
  });

  it('refuses the inbox secret', async () => {
    const { secret } = await setup();
    assert.equal((await rpc(secret, 'tools/list')).status, 403);
  });
});

describe('delivery stats', () => {
  it('records a connector connection as mcp, and an API agent that later uses /mcp', async () => {
    const secret = await h.inbox();
    const connector = await signIn(secret);
    const via = () => h.rows('SELECT name, via FROM connections ORDER BY created_at, name');
    assert.deepEqual(via().map((r) => r.via), ['mcp']);

    const apiKey = await h.connect(secret, 'Muse');
    assert.equal(via().find((r) => r.name === 'Muse').via, 'api');
    await tool(apiKey, 'list_new_notes');
    assert.equal(via().find((r) => r.name === 'Muse').via, 'mcp');
    await tool(connector, 'list_new_notes');
    assert.ok(via().every((r) => r.via === 'mcp'));
  });
});

describe('events (MCP Events, webhook delivery)', () => {
  const SECRET = `whsec_${Buffer.alloc(32, 7).toString('base64')}`;
  const CALLBACK = 'https://chatgpt.example/events/cb';
  const params = (extra = {}) => ({
    name: 'note_received',
    arguments: {},
    delivery: { mode: 'webhook', url: CALLBACK, secret: SECRET },
    cursor: null,
    ...extra,
  });

  async function setup() {
    const secret = await h.inbox();
    const token = await signIn(secret);
    h.now = T0 + MINUTE;
    return { secret, token };
  }

  function signatureOK(f) {
    const key = Buffer.from(SECRET.slice(6), 'base64');
    const signed = `${f.headers['webhook-id']}.${f.headers['webhook-timestamp']}.${f.raw}`;
    return f.headers['webhook-signature'] === `v1,${createHmac('sha256', key).update(signed).digest('base64')}`;
  }

  it('declares events and lists note_received', async () => {
    const { token } = await setup();
    const init = await rpc(token, 'initialize', { protocolVersion: '2025-11-25' });
    assert.deepEqual(init.body.result.capabilities.events, {});
    const list = (await rpc(token, 'events/list')).body.result.events;
    assert.deepEqual(list.map((e) => [e.name, e.delivery]), [['note_received', ['webhook', 'poll']]]);
  });

  it('polls from now, then returns waiting notes oldest first with no text', async () => {
    const { secret, token } = await setup();
    await say(secret, 1);
    await h.settle();
    const poll = async (extra = {}) => (await rpc(token, 'events/poll', { name: 'note_received', arguments: {}, ...extra })).body;

    // From now: the note already waiting is in list_new_notes, not here.
    const start = (await poll({ cursor: null })).result;
    assert.deepEqual(start.events, []);
    assert.match(start.cursor, /^n1:\d+$/);
    assert.equal(start.hasMore, false);
    assert.equal(start.nextPollMs, 60000);
    assert.equal(start.truncated, false);

    h.now += MINUTE;
    await say(secret, 2);
    await say(secret, 3);
    await h.settle();
    const next = (await poll({ cursor: start.cursor })).result;
    assert.deepEqual(next.events.map((e) => e.data.id), [noteId(2), noteId(3)]);
    assert.equal(next.events[0].name, 'note_received');
    assert.match(next.events[0].eventId, /^evt_[0-9a-f]{32}$/);
    assert.equal(next.events[0].data.type, 'ramble.note');
    assert.equal('transcript' in next.events[0].data, false);
    // Same note, same event id, on every poll.
    const again = (await poll({ cursor: start.cursor })).result;
    assert.equal(again.events[0].eventId, next.events[0].eventId);

    // Paging, and a note handled before the poll is left out.
    const page = (await poll({ cursor: start.cursor, maxEvents: 1 })).result;
    assert.equal(page.events.length, 1);
    assert.equal(page.hasMore, true);
    assert.equal(page.nextPollMs, 0);
    await tool(token, 'mark_handled', { id: noteId(3) });
    const rest = (await poll({ cursor: page.cursor })).result;
    assert.deepEqual(rest.events, []);
    assert.equal(rest.hasMore, false);
    assert.deepEqual((await poll({ cursor: next.cursor })).result.events, []);

    // maxAgeMs leaves out older copies.
    h.now += 10 * MINUTE;
    const aged = (await poll({ cursor: start.cursor, maxAgeMs: MINUTE })).result;
    assert.deepEqual(aged.events, []);
    assert.equal(aged.truncated, true);
    assert.equal(aged.resultType, 'complete');
    assert.deepEqual((await poll({ cursor: start.cursor, maxAgeMs: 60 * MINUTE })).result.events.map((e) => e.data.id), [noteId(2)]);

    // Bad input.
    assert.equal((await poll({ cursor: 'bogus' })).error.code, -32602);
    assert.equal((await poll({ cursor: null, maxEvents: 0 })).error.code, -32602);
    assert.equal((await rpc(token, 'events/poll', { name: 'other', arguments: {}, cursor: null })).body.error.code, -32602);
  });

  it('polls only its own connection', async () => {
    const { secret, token } = await setup();
    const other = await signIn(secret);
    const cursorA = (await rpc(token, 'events/poll', { name: 'note_received', arguments: {}, cursor: null })).body.result.cursor;
    const cursorB = (await rpc(other, 'events/poll', { name: 'note_received', arguments: {}, cursor: null })).body.result.cursor;
    h.now += MINUTE;
    await say(secret, 1);
    await h.settle();
    const a = (await rpc(token, 'events/poll', { name: 'note_received', arguments: {}, cursor: cursorA })).body.result;
    const b = (await rpc(other, 'events/poll', { name: 'note_received', arguments: {}, cursor: cursorB })).body.result;
    assert.equal(a.events.length, 1);
    assert.equal(b.events.length, 1);
    assert.notEqual(a.events[0].eventId, b.events[0].eventId);
    const stranger = await signIn(await h.inbox());
    assert.deepEqual((await rpc(stranger, 'events/poll', { name: 'note_received', arguments: {}, cursor: cursorA })).body.result.events, []);
  });

  it('verifies the callback, then sends a signed event when a note lands', async () => {
    const { secret, token } = await setup();
    const sub = (await rpc(token, 'events/subscribe', params())).body.result;
    assert.match(sub.id, /^sub_/);
    assert.equal(sub.refreshBefore, new Date(h.now + 30 * 24 * 60 * MINUTE).toISOString());
    assert.equal(sub.cursor, null);
    assert.equal(h.fetches.length, 1);
    assert.equal(h.fetches[0].url, CALLBACK);
    assert.equal(h.fetches[0].body.type, 'verification');
    assert.equal(h.fetches[0].headers['X-MCP-Subscription-Id'], sub.id);
    assert.ok(signatureOK(h.fetches[0]));

    h.fetches = [];
    await say(secret, 1, 'Book the dentist');
    await h.settle();
    assert.equal(h.fetches.length, 1);
    const f = h.fetches[0];
    assert.equal(f.body.name, 'note_received');
    assert.equal(f.headers['webhook-id'], f.body.eventId);
    assert.equal(f.headers['X-MCP-Subscription-Id'], sub.id);
    assert.ok(signatureOK(f));
    assert.equal(f.body.data.id, noteId(1));
    assert.deepEqual(Object.keys(f.body.data).sort(), ['duration_seconds', 'id', 'received_at', 'recorded_at', 'source', 'type', 'version']);
    assert.equal(f.body.data.type, 'ramble.note');
    assert.equal(f.body.data.version, 1);
    assert.equal('transcript' in f.body.data, false);
    assert.ok(!f.raw.includes('dentist'));
  });

  it('signs with both secrets for an hour after a refresh rotates it', async () => {
    const { secret, token } = await setup();
    await rpc(token, 'events/subscribe', params());
    const NEW = `whsec_${Buffer.alloc(32, 9).toString('base64')}`;
    await rpc(token, 'events/subscribe', params({ delivery: { mode: 'webhook', url: CALLBACK, secret: NEW } }));
    h.fetches = [];
    await say(secret, 1);
    await h.settle();
    const sigs = h.fetches[0].headers['webhook-signature'].split(' ');
    assert.equal(sigs.length, 2);
    h.now += 61 * MINUTE;
    h.fetches = [];
    await say(secret, 2);
    await h.settle();
    assert.equal(h.fetches[0].headers['webhook-signature'].split(' ').length, 1);
  });

  it('refuses a callback that does not echo the challenge, and stores nothing', async () => {
    const { token } = await setup();
    h.echoChallenge = false;
    const res = await rpc(token, 'events/subscribe', params());
    assert.equal(res.body.error.code, -32015);
    assert.equal(res.body.error.data.reason, 'challenge_failed');
    assert.equal(h.rows('SELECT * FROM event_subscriptions').length, 0);
  });

  it('refuses bad URLs, secrets, events and arguments', async () => {
    const { token } = await setup();
    const err = async (p) => (await rpc(token, 'events/subscribe', p)).body.error.code;
    assert.equal(await err(params({ delivery: { mode: 'webhook', url: 'http://chatgpt.example/cb', secret: SECRET } })), -32602);
    assert.equal(await err(params({ delivery: { mode: 'webhook', url: 'https://10.0.0.1/cb', secret: SECRET } })), -32602);
    assert.equal(await err(params({ delivery: { mode: 'webhook', url: CALLBACK, secret: 'whsec_c2hvcnQ=' } })), -32602);
    assert.equal(await err(params({ name: 'note_deleted' })), -32602);
    assert.equal(await err(params({ arguments: { folder: 'x' } })), -32602);
    assert.equal(await err(params({ delivery: { mode: 'webhook', url: 'https://chatgpt.example:8443/cb', secret: SECRET } })), -32602);
    assert.equal(await err(params({ delivery: { mode: 'webhook', url: 'https://relay.test./cb', secret: SECRET } })), -32602);
    assert.equal(h.fetches.length, 0);
  });

  it('reports why verification failed', async () => {
    const { token } = await setup();
    h.pingStatus = 503;
    assert.equal((await rpc(token, 'events/subscribe', params())).body.error.data.reason, 'http_5xx');
    h.pingStatus = 0;
    assert.equal((await rpc(token, 'events/subscribe', params())).body.error.data.reason, 'connection_refused');
  });

  it("refreshes in place without re-verifying, and grants no expiry for ttlMs: null", async () => {
    const { token } = await setup();
    const first = (await rpc(token, 'events/subscribe', params())).body.result;
    h.now += 60 * MINUTE;
    const again = (await rpc(token, 'events/subscribe', params({ ttlMs: null }))).body.result;
    assert.equal(again.id, first.id);
    assert.equal(again.refreshBefore, null);
    assert.equal(h.fetches.length, 1);
    assert.equal(h.rows('SELECT * FROM event_subscriptions').length, 1);
  });

  it('stops after unsubscribe, expiry, or disconnecting in the app', async () => {
    const { secret, token } = await setup();
    await rpc(token, 'events/subscribe', params());
    assert.deepEqual((await rpc(token, 'events/unsubscribe', params({ delivery: { mode: 'webhook', url: CALLBACK } }))).body.result, {});
    assert.deepEqual((await rpc(token, 'events/unsubscribe', params({ delivery: { url: CALLBACK } }))).body.result, {});
    h.fetches = [];
    await say(secret, 1);
    await h.settle();
    assert.equal(h.fetches.length, 0);

    await rpc(token, 'events/subscribe', params({ ttlMs: MINUTE }));
    h.now += 2 * MINUTE;
    h.fetches = [];
    await say(secret, 2);
    await h.settle();
    assert.equal(h.fetches.length, 0);
    await h.cron();
    assert.equal(h.rows('SELECT * FROM event_subscriptions').length, 0);

    await rpc(token, 'events/subscribe', params());
    const { connections } = (await h.call('GET', '/connections', { auth: secret })).body;
    await h.call('DELETE', `/connections/${connections[0].id}`, { auth: secret });
    assert.equal(h.rows('SELECT * FROM event_subscriptions').length, 0);
    h.fetches = [];
    await say(secret, 3);
    await h.settle();
    assert.equal(h.fetches.length, 0);
  });

  it('keeps a subscription through a 410 for one event, drops it after a week of failures', async () => {
    const { secret, token } = await setup();
    await rpc(token, 'events/subscribe', params());
    h.fetches = [];
    h.pingStatus = 410;
    await say(secret, 1);
    await h.settle();
    assert.equal(h.fetches.length, 1); // not retried
    assert.equal(h.rows('SELECT * FROM event_subscriptions').length, 1);

    h.pingStatus = 200;
    await say(secret, 2);
    await h.settle();
    assert.equal(h.rows('SELECT failing_since FROM event_subscriptions')[0].failing_since, null);

    h.pingStatus = 404;
    await say(secret, 3);
    await h.settle();
    h.now += 6 * 24 * 60 * MINUTE;
    await say(secret, 4);
    await h.settle();
    assert.equal(h.rows('SELECT * FROM event_subscriptions').length, 1);
    h.now += 2 * 24 * 60 * MINUTE;
    await say(secret, 5);
    await h.settle();
    assert.equal(h.rows('SELECT * FROM event_subscriptions').length, 0);
  });

  it('retries a failing callback with the same event id, three tries in all', async () => {
    const { secret, token } = await setup();
    await rpc(token, 'events/subscribe', params());
    h.fetches = [];
    h.pingStatus = 503;
    await say(secret, 1);
    await h.settle();
    assert.equal(h.fetches.length, 3);
    assert.equal(new Set(h.fetches.map((f) => f.body.eventId)).size, 1);
    assert.equal(h.rows('SELECT last_status FROM event_subscriptions')[0].last_status, 503);
  });

  it('sends once per new copy: not for repeat uploads, not to a connection that got none', async () => {
    const { secret, token } = await setup();
    await rpc(token, 'events/subscribe', params());
    h.fetches = [];
    await say(secret, 1);
    await h.settle();
    await say(secret, 1);
    await h.settle();
    assert.equal(h.fetches.length, 1);

    // A second connector on the same inbox gets its own event; another inbox's gets none.
    const second = await signIn(secret);
    await rpc(second, 'events/subscribe', params({ delivery: { mode: 'webhook', url: 'https://chatgpt.example/second', secret: SECRET } }));
    const stranger = await signIn(await h.inbox());
    await rpc(stranger, 'events/subscribe', params({ delivery: { mode: 'webhook', url: 'https://chatgpt.example/stranger', secret: SECRET } }));
    h.now += MINUTE;
    h.fetches = [];
    await say(secret, 2);
    await h.settle();
    assert.deepEqual(h.fetches.map((f) => f.url).sort(), [CALLBACK, 'https://chatgpt.example/second']);
  });
});

describe('events: long gaps and many chats', () => {
  const SECRET = `whsec_${Buffer.alloc(32, 7).toString('base64')}`;
  const sub = (url, extra = {}) => ({ name: 'note_received', arguments: {}, delivery: { mode: 'webhook', url, secret: SECRET }, ...extra });

  it('still wakes the agent after weeks without a note', async () => {
    const secret = await h.inbox();
    const token = await signIn(secret);
    await rpc(token, 'events/subscribe', sub('https://chatgpt.example/a'));
    await rpc(token, 'events/subscribe', sub('https://chatgpt.example/b', { ttlMs: null }));
    h.now = T0 + 29 * 24 * 60 * MINUTE;
    await h.cron();
    h.fetches = [];
    await say(secret, 1);
    await h.settle();
    assert.equal(h.fetches.length, 2);
    h.now = T0 + 400 * 24 * 60 * MINUTE;
    await h.cron();
    assert.deepEqual(h.rows('SELECT url FROM event_subscriptions').map((r) => r.url), ['https://chatgpt.example/b']);
  });

  it('keeps the 10 newest subscriptions; the oldest gives way', async () => {
    const secret = await h.inbox();
    const token = await signIn(secret);
    for (let i = 0; i < 11; i++) {
      h.now = T0 + i * MINUTE;
      assert.ok((await rpc(token, 'events/subscribe', sub(`https://chatgpt.example/${i}`))).body.result);
    }
    const urls = h.rows('SELECT url FROM event_subscriptions').map((r) => r.url);
    assert.equal(urls.length, 10);
    assert.ok(!urls.includes('https://chatgpt.example/0'));
  });
});

describe('review inbox', () => {
  const REVIEW_CODE = 'REVIEW-ABCD-EFGH-JKMN';

  async function reviewSignIn(code = REVIEW_CODE) {
    const clientId = await registerClient();
    const params = await authParams(clientId);
    const res = await send('POST', '/authorize', { form: { ...params, pairing_code: code } });
    if (res.status !== 302) return { res };
    const authCode = new URL(res.headers.get('Location')).searchParams.get('code');
    const tok = await send('POST', '/token', {
      form: { grant_type: 'authorization_code', code: authCode, redirect_uri: REDIRECT, client_id: clientId, code_verifier: VERIFIER },
    });
    assert.equal(tok.status, 200, tok.text);
    return { token: JSON.parse(tok.text).access_token };
  }

  it('is off until REVIEW_CODE is set', async () => {
    const { res } = await reviewSignIn();
    assert.equal(res.status, 400);
  });

  it('signs in any number of times, only to sample notes, and restocks', async () => {
    h.envExtra = { REVIEW_CODE };
    const secret = await h.inbox();
    await say(secret, 1, 'a real note');
    const a = await reviewSignIn('review abcd efgh jkmn');
    const b = await reviewSignIn();
    const listA = (await tool(a.token, 'list_new_notes')).structuredContent;
    assert.equal(listA.notes.length, 5);
    assert.match(listA.notes[0].transcript_preview, /dentist/);
    assert.ok(!JSON.stringify(listA).includes('a real note'));
    // Marking every note handled on one connection leaves the other alone, then restocks.
    for (const n of listA.notes) assert.equal((await tool(a.token, 'mark_handled', { id: n.id })).structuredContent.handled, true);
    assert.equal((await tool(b.token, 'list_new_notes')).structuredContent.notes.length, 5);
    assert.equal((await tool(a.token, 'list_new_notes')).structuredContent.notes.length, 5);
    const note = (await tool(a.token, 'get_note', { id: listA.notes[0].id })).structuredContent;
    assert.match(note.transcript, /dentist/);
  });

  it('drops the oldest reviewer instead of filling up', async () => {
    h.envExtra = { REVIEW_CODE };
    const first = await reviewSignIn();
    for (let i = 0; i < 10; i++) {
      h.now = T0 + (i + 1) * MINUTE;
      await reviewSignIn();
    }
    assert.equal(h.rows(`SELECT COUNT(*) AS n FROM connections WHERE inbox_id = 'review'`)[0].n, 10);
    assert.equal((await rpc(first.token, 'ping')).status, 401);
  });

  it('ignores a review code that is too short', async () => {
    h.envExtra = { REVIEW_CODE: 'short' };
    const { res } = await reviewSignIn('short');
    assert.equal(res.status, 400);
  });
});

describe('directory domain checks', () => {
  it('serves each token as plain text, 404 when unset', async () => {
    assert.equal((await send('GET', '/.well-known/openai-apps-challenge')).status, 404);
    h.envExtra = { OPENAI_APPS_CHALLENGE: 'tok-openai\n', GOOGLE_CONNECTED_APPS_TOKEN: 'tok-google' };
    const openai = await send('GET', '/.well-known/openai-apps-challenge');
    assert.equal(openai.status, 200);
    assert.equal(openai.text, 'tok-openai');
    assert.match(openai.headers.get('Content-Type'), /^text\/plain/);
    assert.equal((await send('GET', '/.well-known/google-connected-apps')).text, 'tok-google');
  });

  it('answers Muse only for its own challenge token', async () => {
    assert.equal((await send('GET', '/.well-known/muse-challenge/abc123')).status, 404);
    h.envExtra = { MUSE_CHALLENGE: 'abc123' };
    const ok = await send('GET', '/.well-known/muse-challenge/abc123');
    assert.equal(ok.status, 200);
    assert.equal(ok.text, 'muse-challenge=abc123');
    assert.match(ok.headers.get('Content-Type'), /^text\/plain/);
    assert.equal((await send('GET', '/.well-known/muse-challenge/other')).status, 404);
  });
});
