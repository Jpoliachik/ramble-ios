// OAuth for the MCP connector (specs/connector.md). Just enough of OAuth 2.1
// for a remote MCP client such as Claude: discovery metadata, dynamic client
// registration, an authorization page and a token endpoint.
//
// There are no accounts. The sign-in page asks for the pairing code the
// Ramble app shows on its Connect screen, the same code an agent sends to
// POST /pair/exchange. Redeeming the authorization code makes one agent
// connection, and its agent key (rmba_) is the access token. It never
// expires; disconnecting the agent in the app revokes it.

import { address, limit } from './auth.js';
import { MINUTE, json, randomToken, readJSON, sha256Hex } from './http.js';
import { claimPairCode, cleanName, createConnection, pairCodeWasUsed } from './relay.js';
import { claimReviewCode, isReviewCode } from './review.js';
import { APP_STORE_QR_PATH, APP_STORE_URL, ICON_PNG_BASE64 } from './signin-assets.js';

export const OAUTH_CODE_TTL_MS = 10 * MINUTE;
export const CLIENT_UNUSED_TTL_MS = 24 * 60 * MINUTE;
const MAX_REDIRECT_URIS = 5;
const MAX_URI_LENGTH = 2000;

const origin = (ctx) => ctx.origin.replace(/\/+$/, '');
export const resourceURL = (ctx) => `${origin(ctx)}/mcp`;
export const resourceMetadataURL = (ctx) => `${origin(ctx)}/.well-known/oauth-protected-resource`;

// --- Discovery ---------------------------------------------------------------

/** RFC 9728: where to sign in for /mcp. */
export function protectedResourceMetadata(_request, ctx) {
  return json({
    resource: resourceURL(ctx),
    authorization_servers: [origin(ctx)],
    bearer_methods_supported: ['header'],
    resource_name: 'Ramble',
    resource_documentation: 'https://ramble.watch/docs',
  });
}

/** RFC 8414. */
export function authorizationServerMetadata(_request, ctx) {
  const base = origin(ctx);
  return json({
    issuer: base,
    authorization_endpoint: `${base}/authorize`,
    token_endpoint: `${base}/token`,
    registration_endpoint: `${base}/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    authorization_response_iss_parameter_supported: true,
    service_documentation: 'https://ramble.watch/docs',
  });
}

// --- Registration ------------------------------------------------------------

const oauthError = (status, error, description) =>
  json({ error, ...(description ? { error_description: description } : {}) }, status);

const LOOPBACK = ['localhost', '127.0.0.1', '[::1]'];
const parseURL = (value) => {
  try {
    return new URL(value);
  } catch {
    return null;
  }
};
const isLoopback = (url) => url.protocol === 'http:' && LOOPBACK.includes(url.hostname);

/** HTTPS, or http on the local machine for developer tools. */
export function validRedirectURI(value) {
  if (typeof value !== 'string' || value.length > MAX_URI_LENGTH) return false;
  const url = parseURL(value);
  if (!url || url.hash || url.username || url.password) return false;
  return url.protocol === 'https:' || isLoopback(url);
}

/**
 * Exact match, except that a loopback redirect matches on any port
 * (RFC 8252 §7.3): local clients such as Claude Code pick a new port each run.
 */
export function redirectMatches(registered, given) {
  if (registered.includes(given)) return true;
  const url = parseURL(given);
  if (!url || !isLoopback(url)) return false;
  const portless = (u) => `${u.protocol}//${u.hostname}${u.pathname}${u.search}`;
  return registered.some((r) => {
    const reg = parseURL(r);
    return reg && isLoopback(reg) && portless(reg) === portless(url);
  });
}

/**
 * RFC 7591, public clients only. Claude registers a client on every new
 * connection, and all its traffic comes from a few addresses, so the
 * per-address limit is high; it only stops floods. Clients never used to
 * sign in are deleted after a day.
 */
export async function register(request, ctx) {
  const limited = await limit(ctx, ['oauth_register', address(request, ctx)]);
  if (limited) return limited;

  const body = await readJSON(request);
  const uris = body?.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > MAX_REDIRECT_URIS || !uris.every(validRedirectURI)) {
    return oauthError(400, 'invalid_redirect_uri', `"redirect_uris" must be 1–${MAX_REDIRECT_URIS} https:// URLs`);
  }
  const id = `rmbc_${randomToken(16)}`;
  const name = cleanName(body.client_name);
  await ctx.db
    .prepare('INSERT INTO oauth_clients (id, name, redirect_uris, created_at) VALUES (?, ?, ?, ?)')
    .bind(id, name, JSON.stringify(uris), ctx.now)
    .run();
  return json(
    {
      client_id: id,
      client_id_issued_at: Math.floor(ctx.now / 1000),
      ...(name ? { client_name: name } : {}),
      redirect_uris: uris,
      grant_types: ['authorization_code'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    },
    201,
  );
}

async function findClient(ctx, id) {
  if (typeof id !== 'string' || !id) return null;
  const row = await ctx.db.prepare('SELECT id, name, redirect_uris FROM oauth_clients WHERE id = ?').bind(id).first();
  return row ? { id: row.id, name: row.name, redirectURIs: JSON.parse(row.redirect_uris) } : null;
}

// --- Authorization -----------------------------------------------------------

const AUTH_FIELDS = ['response_type', 'client_id', 'redirect_uri', 'state', 'code_challenge', 'code_challenge_method', 'scope', 'resource'];

/**
 * Checks the request's OAuth parameters. Until the client and redirect URI
 * are known good, errors are shown on the page, never redirected.
 * Returns { params, client } or { response }.
 */
async function checkAuthorizeParams(params, ctx) {
  const client = await findClient(ctx, params.client_id);
  if (!client) return { response: errorPage(400, 'This connector isn’t registered with Ramble. Remove it and add it again.') };
  if (!redirectMatches(client.redirectURIs, params.redirect_uri)) {
    return { response: errorPage(400, 'This sign-in link doesn’t match the connector. Remove it and add it again.') };
  }
  if (params.response_type !== 'code') return { response: redirectError(params, 'unsupported_response_type', ctx) };
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(params.code_challenge ?? '') || params.code_challenge_method !== 'S256') {
    return { response: redirectError(params, 'invalid_request', ctx, 'PKCE with S256 is required') };
  }
  return { params, client };
}

function redirectError(params, error, ctx, description) {
  const url = new URL(params.redirect_uri);
  url.searchParams.set('error', error);
  if (description) url.searchParams.set('error_description', description);
  if (params.state) url.searchParams.set('state', params.state);
  url.searchParams.set('iss', origin(ctx));
  return redirect(url.href);
}

const redirect = (location) => new Response(null, { status: 302, headers: { Location: location, 'Cache-Control': 'no-store' } });

/** GET /authorize: the sign-in page. */
export async function authorizePage(request, ctx) {
  const query = new URL(request.url).searchParams;
  const params = Object.fromEntries(AUTH_FIELDS.map((k) => [k, query.get(k) ?? '']));
  const checked = await checkAuthorizeParams(params, ctx);
  if (checked.response) return checked.response;
  return signInPage(checked.params, checked.client);
}

/**
 * POST /authorize: the person submitted the pairing code (or the whole
 * message the app copies). A good code is claimed and the browser goes back
 * to the connector with a one-time authorization code.
 */
export async function authorizeSubmit(request, ctx) {
  const form = await readForm(request);
  const params = Object.fromEntries(AUTH_FIELDS.map((k) => [k, form[k] ?? '']));
  const checked = await checkAuthorizeParams(params, ctx);
  if (checked.response) return checked.response;
  const { client } = checked;

  const typed = typeof form.pairing_code === 'string' ? form.pairing_code.slice(0, 500) : '';
  const review = await isReviewCode(ctx.env, form.pairing_code);
  const pairCode = review ? null : extractPairCode(form.pairing_code);
  if (!review && !pairCode) return signInPage(params, client, 'That doesn’t look like a pairing code.', typed);
  const claimed = review ? await claimReviewCode(ctx) : await claimPairCode(ctx, pairCode);
  if (!claimed) {
    const used = await pairCodeWasUsed(ctx, pairCode);
    return signInPage(
      params,
      client,
      used ? 'That code was already used. Make a new one in Ramble.' : 'That code didn’t work. Codes last 10 minutes, so make a new one in Ramble.',
      typed,
    );
  }

  const code = randomToken(32);
  await ctx.db
    .prepare(
      `INSERT INTO oauth_codes (code_hash, client_id, redirect_uri, code_challenge, inbox_id, connection_id, name, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      await sha256Hex(code),
      client.id,
      params.redirect_uri,
      params.code_challenge,
      claimed.inboxId,
      claimed.connectionId,
      client.name,
      ctx.now + OAUTH_CODE_TTL_MS,
    )
    .run();

  const url = new URL(params.redirect_uri);
  url.searchParams.set('code', code);
  if (params.state) url.searchParams.set('state', params.state);
  url.searchParams.set('iss', origin(ctx));
  return redirect(url.href);
}

/** The code alone, or the whole "My pairing code is …" message pasted in. */
export function extractPairCode(input) {
  if (typeof input !== 'string') return null;
  const text = input.trim();
  const inMessage = text.match(/\b[2-9A-Z]{4}-[2-9A-Z]{4}-[2-9A-Z]{4}\b/i);
  if (inMessage) return inMessage[0];
  const bare = text.replace(/[\s-]/g, '');
  return /^[2-9A-Z]{12}$/i.test(bare) ? bare : null;
}

// --- Token -------------------------------------------------------------------

/**
 * POST /token: authorization_code with PKCE. The code is used up by the first
 * attempt, right or wrong. Success makes the agent connection.
 */
export async function token(request, ctx) {
  const form = await readForm(request);
  if (form.grant_type !== 'authorization_code') {
    return oauthError(400, 'unsupported_grant_type', 'Only authorization_code is supported');
  }
  if (typeof form.code !== 'string' || !form.code || typeof form.code_verifier !== 'string') {
    return oauthError(400, 'invalid_request', '"code" and "code_verifier" are required');
  }
  const row = await ctx.db
    .prepare('DELETE FROM oauth_codes WHERE code_hash = ? RETURNING *')
    .bind(await sha256Hex(form.code))
    .first();
  if (
    !row ||
    row.expires_at <= ctx.now ||
    row.client_id !== form.client_id ||
    row.redirect_uri !== form.redirect_uri ||
    (await pkceChallenge(form.code_verifier)) !== row.code_challenge
  ) {
    return oauthError(400, 'invalid_grant', 'The authorization code is invalid, expired or already used');
  }
  const accessToken = await createConnection(ctx, { inboxId: row.inbox_id, connectionId: row.connection_id, name: row.name, via: 'mcp' });
  if (!accessToken) return oauthError(400, 'invalid_grant', 'This Ramble inbox already has the most agents it can connect');
  await ctx.db.prepare('UPDATE oauth_clients SET last_used_at = ? WHERE id = ?').bind(ctx.now, row.client_id).run();
  return json({ access_token: accessToken, token_type: 'Bearer' });
}

export async function pkceChallenge(verifier) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Form-encoded per OAuth; JSON accepted too. */
async function readForm(request) {
  const text = await request.text().catch(() => '');
  if (/^\s*\{/.test(text)) {
    try {
      const body = JSON.parse(text);
      return body && typeof body === 'object' ? body : {};
    } catch {
      return {};
    }
  }
  return Object.fromEntries(new URLSearchParams(text));
}

/**
 * Cron: unredeemed authorization codes (their claimed pairing codes just
 * lapse), and clients a day old that never signed anyone in.
 */
export async function purgeOAuthCodes(db, now) {
  await db.batch([
    db.prepare('DELETE FROM oauth_codes WHERE expires_at <= ?').bind(now),
    db.prepare('DELETE FROM oauth_clients WHERE last_used_at IS NULL AND created_at <= ?').bind(now - CLIENT_UNUSED_TTL_MS),
  ]);
}

// --- Pages -------------------------------------------------------------------

const escape = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const STYLE = `
  :root { --bg: #f9f5ed; --card: #fff; --ink: #141210; --soft: #403b33; --faint: #7a7163; --hair: #e8e5df; --box: #f9f5ed; --ph: #8f8676; --amber: #d97706; --amber-text: #b45309; --on-amber: #fff; --err: #b42318; }
  @media (prefers-color-scheme: dark) {
    :root { --bg: #141210; --card: #1d1a17; --ink: #f4efe7; --soft: #c9c2b5; --faint: #8a8275; --hair: #2a2723; --box: #141210; --ph: #7a7366; --amber: #f59e0b; --amber-text: #fbbf5a; --on-amber: #1f1404; --err: #f97066; }
  }
  * { box-sizing: border-box; }
  [hidden] { display: none !important; }
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 24px 16px; background: var(--bg); color: var(--ink); font: 16px/1.5 -apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", Arial, sans-serif; }
  main { width: 100%; max-width: 420px; }
  a { color: var(--amber-text); }
  .card { background: var(--card); border: 1px solid var(--hair); border-radius: 20px; padding: 28px 22px; }
  .mark { display: flex; align-items: center; gap: 8px; font: italic 700 20px/1 "New York", Georgia, serif; margin-bottom: 24px; }
  .mark::before { content: ""; width: 10px; height: 10px; border-radius: 50%; background: var(--amber); }
  h1 { font: 600 24px/1.2 "New York", ui-serif, Georgia, serif; margin: 0 0 8px; }
  p { color: var(--soft); margin: 0 0 16px; }
  button { width: 100%; padding: 14px; border: 0; border-radius: 14px; background: var(--amber); color: var(--on-amber); font: 600 17px/1 -apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", Arial, sans-serif; cursor: pointer; }
  button:focus-visible, input:focus, textarea:focus, a:focus-visible { outline: 2px solid var(--amber); outline-offset: 2px; }
  .head { display: flex; align-items: center; gap: 14px; margin-bottom: 16px; }
  .head img { width: 56px; height: 56px; border-radius: 13px; box-shadow: 0 1px 3px rgba(20, 18, 16, 0.18); }
  .head h1 { margin: 0; }
  .host { color: var(--faint); font-size: 14px; margin: 0; }
  .cols { display: grid; gap: 12px; }
  ol { list-style: none; margin: 0; padding: 0; display: grid; gap: 18px; }
  li { display: flex; gap: 14px; }
  .n { flex: none; width: 28px; height: 28px; border-radius: 50%; color: #fff; font-weight: 600; font-size: 14px; line-height: 28px; text-align: center; }
  li h2 { font-size: 16px; line-height: 1.3; margin: 3px 0 4px; }
  li p { font-size: 15px; margin: 0; }
  .store { display: inline-block; margin-top: 4px; padding: 9px 14px; border-radius: 10px; background: var(--ink); color: var(--bg); font-size: 14px; font-weight: 600; text-decoration: none; }
  .qr { display: none; gap: 14px; align-items: center; margin-top: 6px; }
  .qr svg { flex: none; width: 112px; height: 112px; padding: 8px; background: #fff; border: 1px solid var(--hair); border-radius: 12px; }
  .skip { color: var(--faint); font-size: 13px; margin-top: 6px; }
  label { display: block; font-size: 14px; font-weight: 600; color: var(--soft); margin-bottom: 8px; }
  .boxes { display: flex; align-items: center; gap: 6px; }
  .boxes span { color: var(--faint); font: 500 18px ui-monospace, "SF Mono", Menlo, monospace; }
  .boxes input { flex: 1; min-width: 0; width: 100%; height: 54px; padding: 0; border-radius: 12px; border: 1.5px solid var(--hair); background: var(--box); color: var(--ink); font: 600 20px ui-monospace, "SF Mono", Menlo, monospace; letter-spacing: 3px; text-align: center; text-transform: uppercase; }
  .boxes input::placeholder { color: var(--ph); font-weight: 500; }
  textarea { width: 100%; min-height: 56px; resize: vertical; padding: 12px; border-radius: 12px; border: 1px solid var(--hair); background: var(--box); color: var(--ink); font: 16px/1.4 ui-monospace, "SF Mono", Menlo, monospace; }
  .error { color: var(--err); margin: 12px 0 0; }
  form button { margin-top: 16px; }
  .rush { text-align: center; font-size: 14px; margin: 14px 0 0; }
  .fine { color: var(--faint); font-size: 13px; text-align: center; margin: 14px 8px 0; }
  @media (min-width: 760px) and (hover: hover) and (pointer: fine) {
    main.wide { max-width: 900px; }
    main.wide .cols { grid-template-columns: 1fr 1fr; gap: 20px; }
    main.wide .card { padding: 28px; }
    main.wide .card:last-child { display: flex; flex-direction: column; justify-content: center; }
    main.wide .store { display: none; }
    main.wide .qr { display: flex; }
    main.wide .fine { text-align: left; margin-left: 2px; }
  }
`;

/**
 * One self-contained page. Only an inline script carrying this response's
 * nonce may run, and images only from data: URIs.
 */
function page(status, body, { formAction = "'self'", wide = false, script = '' } = {}) {
  const nonce = script ? randomToken(16) : '';
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta name="apple-itunes-app" content="app-id=6761857751">
<title>Connect Ramble</title>
<style>${STYLE}</style>
</head>
<body><main${wide ? ' class="wide"' : ''}>${body}</main>${script ? `<script nonce="${nonce}">${script}</script>` : ''}</body>
</html>`;
  return new Response(html, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; img-src data:;${nonce ? ` script-src 'nonce-${nonce}';` : ''} form-action ${formAction}; frame-ancestors 'none'; base-uri 'none'`,
      'Referrer-Policy': 'no-referrer',
    },
  });
}

// The three code boxes. The real field is the textarea, which works without
// script and takes anything (the whole copied message, the review code).
// With script, the boxes stand in for it while what's typed or pasted reads as
// a pairing code, and fill the textarea on submit; anything else goes back to
// the textarea as typed.
const BOXES_SCRIPT = `(() => {
  const area = document.getElementById('pairing_code');
  const wrap = document.getElementById('boxes');
  const parts = Array.from(wrap.querySelectorAll('input'));
  const label = document.getElementById('code_label');
  const asCode = (text) => {
    const t = String(text).trim();
    // Not a run inside a longer dashed string, such as a grouped review code.
    const m = t.match(/(?<![-\\w])([2-9A-Z]{4})-([2-9A-Z]{4})-([2-9A-Z]{4})(?![-\\w])/i);
    if (m) return m.slice(1).map((s) => s.toUpperCase());
    const bare = t.replace(/[\\s-]/g, '').toUpperCase();
    return /^[2-9A-Z]{12}$/.test(bare) ? [bare.slice(0, 4), bare.slice(4, 8), bare.slice(8)] : null;
  };
  const boxes = (on) => {
    wrap.hidden = !on;
    area.hidden = on;
    area.required = !on;
    label.htmlFor = on ? 'code_1' : 'pairing_code';
  };
  const plain = (text) => {
    area.value = text;
    boxes(false);
    area.focus();
  };
  const fill = (groups) => {
    groups.forEach((g, i) => { parts[i].value = g; });
    parts[2].focus();
  };
  const start = asCode(area.value);
  if (start) parts.forEach((p, i) => { p.value = start[i]; });
  boxes(Boolean(start) || !area.value.trim());

  parts.forEach((p, i) => {
    p.addEventListener('paste', (e) => {
      const text = (e.clipboardData || window.clipboardData).getData('text');
      const groups = asCode(text);
      e.preventDefault();
      if (groups) fill(groups);
      else if (/^[2-9A-Z]{1,4}$/i.test(text.trim())) { p.value = text.trim().toUpperCase(); if (i < 2 && p.value.length === 4) parts[i + 1].focus(); }
      else plain(parts.slice(0, i).map((q) => q.value).join('') + text);
    });
    p.addEventListener('input', () => {
      const raw = p.value;
      const v = raw.toUpperCase().replace(/[^0-9A-Z]/g, '');
      if (v.length <= 4) {
        p.value = v;
        if (v.length === 4 && i < 2) parts[i + 1].focus();
        return;
      }
      const groups = asCode(parts.slice(0, i).map((q) => q.value).join('') + v);
      if (groups) fill(groups);
      else plain(parts.slice(0, i).map((q) => q.value).join('') + raw);
    });
    p.addEventListener('keydown', (e) => {
      if (e.key === 'Backspace' && !p.value && i > 0) { e.preventDefault(); parts[i - 1].focus(); }
    });
  });

  area.form.addEventListener('submit', (e) => {
    if (wrap.hidden) return;
    const joined = parts.map((q) => q.value).join('-');
    if (joined.length !== 14) { e.preventDefault(); parts.find((q) => q.value.length < 4).focus(); return; }
    area.value = joined;
  });
})();`;

const STEP_COLORS = ['#F0963F', '#E2645C', '#B84A78'];

function signInPage(params, client, error, typed = '') {
  const back = new URL(params.redirect_uri);
  const name = client.name ? escape(client.name) : '';
  const hidden = AUTH_FIELDS.map((k) => `<input type="hidden" name="${k}" value="${escape(params[k])}">`).join('');
  const step = (i, title, detail) =>
    `<li><span class="n" style="background:${STEP_COLORS[i]}${i < 2 ? ';color:#1f1404' : ''}" aria-hidden="true">${i + 1}</span><div><h2>${title}</h2>${detail}</div></li>`;
  const box = (i) =>
    `<input id="code_${i}" aria-label="Pairing code, part ${i} of 3" placeholder="XXXX" autocomplete="off" autocapitalize="characters" autocorrect="off" spellcheck="false" enterkeyhint="${i === 3 ? 'go' : 'next'}">`;
  // Any MCP client can register any name, so the page always shows where the
  // browser goes next (the redirect host) under it.
  // Chromium checks form-action on every redirect after the submit too, and
  // some connectors' callbacks hop on to another host (ChatGPT's goes from
  // chatgpt.com to platform.openai.com), so any https: origin is allowed or
  // the browser silently never goes back.
  return page(
    error ? 400 : 200,
    `<header class="head">
  <img src="data:image/png;base64,${ICON_PNG_BASE64}" alt="Ramble">
  <div><h1>Connect ${name || 'your agent'}</h1><p class="host">from ${escape(back.host)}</p></div>
</header>
<div class="cols">
<section class="card" aria-label="Get your code">
<ol>
${step(0, 'Get Ramble on your iPhone', `<a class="store" href="${APP_STORE_URL}">Get it on the App Store</a>
<div class="qr"><svg viewBox="0 0 29 29" shape-rendering="crispEdges" role="img" aria-label="QR code for Ramble on the App Store"><path stroke="#141210" d="${APP_STORE_QR_PATH}"/></svg><p>Scan with your iPhone camera, or <a href="${APP_STORE_URL}">open the App Store</a>.</p></div>
<p class="skip">Already have it? Go to step 2.</p>`)}
${step(1, 'Open Ramble', '<p>Settings → Your agent → Connect</p>')}
${step(2, 'Tap the code to copy it', '<p>Then paste it here.</p>')}
</ol>
</section>
<section class="card">
<form method="post" action="/authorize">${hidden}
  <label id="code_label" for="pairing_code">Pairing code</label>
  <div class="boxes" id="boxes" hidden>${box(1)}<span aria-hidden="true">–</span>${box(2)}<span aria-hidden="true">–</span>${box(3)}</div>
  <textarea id="pairing_code" name="pairing_code" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="XXXX-XXXX-XXXX" required>${escape(typed)}</textarea>
  ${error ? `<p class="error" role="alert">${escape(error)}</p>` : ''}
  <button type="submit">Connect</button>
</form>
<p class="rush">No rush. Take your time setting up.</p>
</section>
</div>
<p class="fine">${name || 'It'} can read your new notes. Disconnect anytime in Ramble.</p>`,
    { formAction: `'self' https:`, wide: true, script: BOXES_SCRIPT },
  );
}

function errorPage(status, message) {
  return page(status, `<div class="card"><div class="mark">Ramble</div><h1>Can’t connect</h1><p>${escape(message)}</p></div>`);
}

