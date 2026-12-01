const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const TOKEN_KEY = 'drive-token';
const ALBUMS_KEY = 'albums';
const SETTINGS_KEY = 'settings';

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers } });
}
function cookie(request, name) {
  return (request.headers.get('Cookie') || '').split(';').map(x => x.trim()).find(x => x.startsWith(`${name}=`))?.slice(name.length + 1) || '';
}
async function hash(value) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(bytes)].map(x => x.toString(16).padStart(2, '0')).join('');
}
async function currentSession(request, env) {
  const raw = cookie(request, 'esther_admin');
  if (!raw) return null;
  const id = await hash(raw);
  const row = await env.DB.prepare('SELECT id FROM admin_sessions WHERE id = ? AND expires_at > ?').bind(id, Date.now()).first();
  return row ? { raw, id } : null;
}
function sameOrigin(request) { return request.headers.get('Origin') === new URL(request.url).origin; }
async function requireAdmin(request, env, write = false) {
  const session = await currentSession(request, env);
  if (!session) return { error: json({ error: 'Login admin diperlukan.' }, 401) };
  if (write && !sameOrigin(request)) return { error: json({ error: 'Origin tidak valid.' }, 403) };
  return { session };
}
async function getValue(env, key, fallback = null) {
  const row = await env.DB.prepare('SELECT value FROM app_data WHERE key = ?').bind(key).first();
  if (!row) return fallback;
  try { return JSON.parse(row.value); } catch { return fallback; }
}
async function putValue(env, key, value) {
  await env.DB.prepare('INSERT INTO app_data (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(key, JSON.stringify(value)).run();
}
function decodeBase64(value) { const binary = atob(value); return Uint8Array.from(binary, char => char.charCodeAt(0)); }
async function tokenKey(env) {
  const raw = decodeBase64(env.TOKEN_ENCRYPTION_KEY || '');
  if (raw.byteLength !== 32) throw new Error('TOKEN_ENCRYPTION_KEY harus berupa base64 dari 32 byte acak.');
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}
async function saveTokens(env, value) {
  const key = await tokenKey(env), iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify(value)));
  const bytes = new Uint8Array(iv.byteLength + cipher.byteLength); bytes.set(iv); bytes.set(new Uint8Array(cipher), iv.byteLength);
  await putValue(env, TOKEN_KEY, btoa(String.fromCharCode(...bytes)));
}
async function getTokens(env) {
  const packed = await getValue(env, TOKEN_KEY);
  if (!packed) return null;
  const bytes = decodeBase64(packed), iv = bytes.slice(0, 12), cipher = bytes.slice(12);
  const clear = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, await tokenKey(env), cipher);
  return JSON.parse(new TextDecoder().decode(clear));
}
async function postForm(url, form) {
  const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form) });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error_description || body.error || 'Google authentication failed');
  return body;
}
async function validToken(env) {
  const tokens = await getTokens(env);
  if (!tokens) throw new Error('Google Drive belum tersambung.');
  if (tokens.access_token && Date.now() < tokens.expires_at - 60_000) return tokens.access_token;
  if (!tokens.refresh_token) throw new Error('Sambungkan ulang Google Drive untuk memperbarui akses.');
  const refreshed = await postForm('https://oauth2.googleapis.com/token', { client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, refresh_token: tokens.refresh_token, grant_type: 'refresh_token' });
  const next = { ...tokens, ...refreshed, refresh_token: tokens.refresh_token, expires_at: Date.now() + (refreshed.expires_in || 3600) * 1000 };
  await saveTokens(env, next); return next.access_token;
}
async function driveList(token, query) {
  const params = new URLSearchParams({ q: query, pageSize: '1000', orderBy: 'name', fields: 'nextPageToken,files(id,name,mimeType,modifiedTime)', supportsAllDrives: 'true', includeItemsFromAllDrives: 'true' });
  const files = []; let pageToken = '';
  do {
    if (pageToken) params.set('pageToken', pageToken);
    const response = await fetch(`https://www.googleapis.com/drive/v3/files?${params}`, { headers: { authorization: `Bearer ${token}` } });
    const body = await response.json();
    if (!response.ok) throw new Error(body.error?.message || 'Tidak dapat membaca folder Drive.');
    files.push(...(body.files || [])); pageToken = body.nextPageToken || '';
  } while (pageToken);
  return files;
}
async function syncFolder(env, folderId) {
  if (!/^[a-zA-Z0-9_-]{10,}$/.test(folderId)) throw new Error('Pilih folder Drive yang valid.');
  const token = await validToken(env), children = await driveList(token, `'${folderId}' in parents and trashed = false`);
  const folders = children.filter(file => file.mimeType === 'application/vnd.google-apps.folder');
  const previous = await getValue(env, ALBUMS_KEY, []), existing = new Map(previous.map(album => [album.id, album])), albums = [];
  for (const folder of folders) {
    const files = await driveList(token, `'${folder.id}' in parents and trashed = false`);
    const photos = files.filter(file => file.mimeType?.startsWith('image/')).map(file => ({ id: file.id, name: file.name, mimeType: file.mimeType }));
    albums.push({ id: folder.id, name: folder.name, photos, published: Boolean(existing.get(folder.id)?.published), syncedAt: new Date().toISOString() });
  }
  await putValue(env, SETTINGS_KEY, { folderId, syncedAt: new Date().toISOString() });
  await putValue(env, ALBUMS_KEY, albums); return albums;
}
async function bodyJson(request) {
  const length = Number(request.headers.get('content-length') || 0);
  if (length > 100_000) throw new Error('Request terlalu besar.');
  return request.json();
}
function cookieHeaders(value, maxAge) { return { 'set-cookie': `esther_admin=${value}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${maxAge}` }; }
async function handleApi(request, env) {
  const url = new URL(request.url), path = url.pathname;
  if (request.method === 'GET' && path === '/api/config') return json({ clientId: env.GOOGLE_CLIENT_ID || '', apiKey: env.GOOGLE_PICKER_API_KEY || '', projectNumber: env.GOOGLE_PROJECT_NUMBER || '' });
  if (request.method === 'POST' && path === '/api/admin/login') {
    if (!sameOrigin(request)) return json({ error: 'Origin tidak valid.' }, 403);
    const { password = '' } = await bodyJson(request);
    const ipHash = await hash(request.headers.get('CF-Connecting-IP') || 'unknown'), now = Date.now();
    const attempt = await env.DB.prepare('SELECT attempt_count, first_attempt_at, blocked_until FROM login_attempts WHERE ip_hash = ?').bind(ipHash).first();
    if (attempt?.blocked_until > now) return json({ error: 'Terlalu banyak percobaan. Coba lagi dalam 15 menit.' }, 429);
    const passwordOk = Boolean(env.ADMIN_PASSWORD && password && (await hash(password)) === (await hash(env.ADMIN_PASSWORD)));
    if (!passwordOk) {
      const validWindow = attempt && now - attempt.first_attempt_at < 15 * 60_000;
      const count = validWindow ? attempt.attempt_count + 1 : 1;
      await env.DB.prepare('INSERT INTO login_attempts (ip_hash, attempt_count, first_attempt_at, blocked_until) VALUES (?, ?, ?, ?) ON CONFLICT(ip_hash) DO UPDATE SET attempt_count = excluded.attempt_count, first_attempt_at = excluded.first_attempt_at, blocked_until = excluded.blocked_until').bind(ipHash, count, validWindow ? attempt.first_attempt_at : now, count >= 8 ? now + 15 * 60_000 : 0).run();
      return json({ error: 'Password admin salah.' }, 401);
    }
    await env.DB.prepare('DELETE FROM login_attempts WHERE ip_hash = ?').bind(ipHash).run();
    const raw = [...crypto.getRandomValues(new Uint8Array(32))].map(x => x.toString(16).padStart(2, '0')).join('');
    const id = await hash(raw), expires = Date.now() + 7 * 24 * 60 * 60 * 1000;
    await env.DB.prepare('INSERT INTO admin_sessions (id, expires_at) VALUES (?, ?)').bind(id, expires).run();
    return json({ ok: true }, 200, cookieHeaders(raw, 7 * 24 * 60 * 60));
  }
  if (path === '/api/admin/session' && request.method === 'GET') return json({ authenticated: Boolean(await currentSession(request, env)) });
  if (path === '/api/admin/logout' && request.method === 'POST') {
    const auth = await requireAdmin(request, env, true); if (auth.error) return auth.error;
    await env.DB.prepare('DELETE FROM admin_sessions WHERE id = ?').bind(auth.session.id).run(); return json({ ok: true }, 200, cookieHeaders('', 0));
  }
  if (path === '/api/clients' && request.method === 'GET') {
    const albums = await getValue(env, ALBUMS_KEY, []);
    return json(albums.filter(album => album.published).map(album => ({ id: album.id, name: album.name, photos: (album.photos || []).map(photo => ({ name: photo.name, url: `/media/${encodeURIComponent(photo.id)}` })) })), 200, { 'cache-control': 'public, max-age=60' });
  }
  if (path === '/auth/google' && request.method === 'GET') {
    const auth = await requireAdmin(request, env); if (auth.error) return Response.redirect(`${url.origin}/admin.html?login=1`, 302);
    if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) return json({ error: 'Pengaturan OAuth Google belum lengkap.' }, 503);
    const state = [...crypto.getRandomValues(new Uint8Array(24))].map(x => x.toString(16).padStart(2, '0')).join('');
    await env.DB.prepare('INSERT INTO oauth_states (state, session_id, expires_at) VALUES (?, ?, ?)').bind(await hash(state), auth.session.id, Date.now() + 10 * 60_000).run();
    const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    authUrl.search = new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, redirect_uri: `${url.origin}/oauth2/callback`, response_type: 'code', scope: DRIVE_SCOPE, access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true', state }).toString();
    return Response.redirect(authUrl.toString(), 302);
  }
  if (path === '/oauth2/callback' && request.method === 'GET') {
    const state = url.searchParams.get('state') || '', session = await currentSession(request, env), stateHash = await hash(state);
    const row = await env.DB.prepare('SELECT session_id, expires_at FROM oauth_states WHERE state = ?').bind(stateHash).first();
    await env.DB.prepare('DELETE FROM oauth_states WHERE state = ?').bind(stateHash).run();
    if (!session || !row || row.session_id !== session.id || row.expires_at < Date.now() || url.searchParams.has('error')) return Response.redirect(`${url.origin}/admin.html?drive=error`, 302);
    const tokenResponse = await postForm('https://oauth2.googleapis.com/token', { code: url.searchParams.get('code') || '', client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, redirect_uri: `${url.origin}/oauth2/callback`, grant_type: 'authorization_code' });
    const old = await getTokens(env) || {};
    await saveTokens(env, { ...tokenResponse, refresh_token: tokenResponse.refresh_token || old.refresh_token, expires_at: Date.now() + (tokenResponse.expires_in || 3600) * 1000 });
    return Response.redirect(`${url.origin}/admin.html?drive=connected`, 302);
  }
  const needsAdmin = path === '/api/status' || path === '/api/albums' || path === '/api/access-token' || path === '/api/sync' || /^\/api\/albums\/[^/]+\/(publish|unpublish)$/.test(path);
  if (needsAdmin) { const auth = await requireAdmin(request, env, request.method !== 'GET'); if (auth.error) return auth.error; }
  if (request.method === 'GET' && path === '/api/status') return json({ connected: Boolean(await getValue(env, TOKEN_KEY)), settings: await getValue(env, SETTINGS_KEY, {}) });
  if (request.method === 'GET' && path === '/api/albums') return json(await getValue(env, ALBUMS_KEY, []));
  if (request.method === 'GET' && path === '/api/access-token') return json({ accessToken: await validToken(env) });
  if (request.method === 'POST' && path === '/api/sync') {
    const body = await bodyJson(request), albums = await syncFolder(env, String(body.folderId || ''));
    return json({ albums, syncedAt: new Date().toISOString() });
  }
  const publish = path.match(/^\/api\/albums\/([a-zA-Z0-9_-]+)\/(publish|unpublish)$/);
  if (request.method === 'POST' && publish) {
    const albums = await getValue(env, ALBUMS_KEY, []), album = albums.find(item => item.id === publish[1]);
    if (!album) return json({ error: 'Album tidak ditemukan.' }, 404);
    album.published = publish[2] === 'publish'; await putValue(env, ALBUMS_KEY, albums); return json(album);
  }
  const media = path.match(/^\/(media|admin-media)\/([a-zA-Z0-9_-]+)$/);
  if (media && request.method === 'GET') {
    const isAdmin = media[1] === 'admin-media';
    if (isAdmin) { const auth = await requireAdmin(request, env); if (auth.error) return auth.error; }
    const albums = await getValue(env, ALBUMS_KEY, []), visible = albums.filter(album => isAdmin || album.published);
    if (!visible.some(album => (album.photos || []).some(photo => photo.id === media[2]))) return json({ error: 'Not found' }, 404);
    const token = await validToken(env), upstream = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(media[2])}?alt=media&supportsAllDrives=true`, { headers: { authorization: `Bearer ${token}` } });
    if (!upstream.ok) return json({ error: 'Foto tidak dapat dimuat.' }, upstream.status);
    return new Response(upstream.body, { status: 200, headers: { 'content-type': upstream.headers.get('content-type') || 'application/octet-stream', 'cache-control': isAdmin ? 'no-store' : 'public, max-age=60', 'x-content-type-options': 'nosniff' } });
  }
  return json({ error: 'Not found' }, 404);
}

export default {
  async fetch(request, env) {
    try {
      const url = new URL(request.url);
      if (url.pathname.startsWith('/api/') || url.pathname === '/auth/google' || url.pathname === '/oauth2/callback' || url.pathname.startsWith('/media/') || url.pathname.startsWith('/admin-media/')) return await handleApi(request, env);
      if (url.pathname === '/admin.html') return env.ASSETS.fetch(request);
      if (url.pathname === '/admin' || url.pathname === '/admin/') return Response.redirect(`${url.origin}/admin.html`, 302);
      if (url.pathname === '/clients' || url.pathname === '/clients/') return Response.redirect(`${url.origin}/clients.html`, 302);
      return env.ASSETS.fetch(request);
    } catch (error) { return json({ error: error.message || 'Terjadi kesalahan server.' }, 500); }
  }
};
