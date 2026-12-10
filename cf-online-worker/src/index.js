// TenZora online-server — Cloudflare port of online-server/server.js (Render).
// Behaviour parity port only: same events, same data shapes, same counting.
// Transport change socket.io -> native WebSocket is the only forced change.
// Identity: original verified JWT then read the account from MongoDB.
// Workers cannot use the Mongo TCP driver, so the account read goes through
// backend-core's existing GET /auth/me (same checks: account exists,
// isBot, tokenVersion). No backend change needed.

const ALARM_MS = 5000; // original: broadcastCounts every 5 seconds

function b64urlToBytes(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  const bin = atob(s);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

// HS256 JWT verify, equivalent to jsonwebtoken.verify(token, JWT_SECRET)
export async function verifyJwt(token, secret) {
  if (!secret) throw new Error('jwt secret missing');
  const parts = String(token).split('.');
  if (parts.length !== 3) throw new Error('jwt malformed');
  const [head, body, sig] = parts;
  const header = JSON.parse(new TextDecoder().decode(b64urlToBytes(head)));
  if (header.alg !== 'HS256') throw new Error('jwt alg');
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']
  );
  const ok = await crypto.subtle.verify(
    'HMAC', key, b64urlToBytes(sig),
    new TextEncoder().encode(`${head}.${body}`)
  );
  if (!ok) throw new Error('jwt signature');
  const payload = JSON.parse(new TextDecoder().decode(b64urlToBytes(body)));
  if (payload.exp && payload.exp * 1000 <= Date.now()) throw new Error('jwt expired');
  if (payload.nbf && payload.nbf * 1000 > Date.now()) throw new Error('jwt not active');
  return payload;
}

export class OnlinePresence {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  // --- original helpers, same logic, sockets carry their own record ---
  records() {
    return this.state.getWebSockets()
      .map((ws) => ({ ws, rec: ws.deserializeAttachment() }))
      .filter((r) => r.rec);
  }

  getRegisteredUsers() {
    const userMap = new Map();
    for (const { rec } of this.records()) {
      if (rec.kind === 'admin') userMap.set(rec.user.username, { ...rec.user, isAdmin: true });
    }
    for (const { rec } of this.records()) {
      if (rec.kind === 'registered' && !userMap.has(rec.user.username)) {
        userMap.set(rec.user.username, { ...rec.user, isAdmin: false });
      }
    }
    return Array.from(userMap.values());
  }

  getUniqueCounts() {
    const registered = new Set();
    const guests = new Set();
    for (const { rec } of this.records()) {
      if (rec.kind === 'guest') guests.add(rec.ip);
      else if (rec.user?.username) registered.add(rec.user.username);
    }
    return { uniqueRegistered: registered.size, guests: guests.size, total: registered.size + guests.size };
  }

  getCountsForUser() {
    const c = this.getUniqueCounts();
    return { total: c.total, registered: c.uniqueRegistered, guests: c.guests, users: this.getRegisteredUsers() };
  }

  send(ws, event, data) {
    try { ws.send(JSON.stringify({ event, data })); } catch {}
  }

  broadcastCounts() {
    const counts = this.getCountsForUser();
    for (const ws of this.state.getWebSockets()) this.send(ws, 'online-count', counts);
  }

  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname === '/ws') {
      if (request.headers.get('Upgrade') !== 'websocket') {
        return new Response('Expected websocket', { status: 426 });
      }
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      const ip = request.headers.get('CF-Connecting-IP')
        || (request.headers.get('x-forwarded-for') || '').split(',')[0].trim()
        || 'unknown';
      this.state.acceptWebSocket(server);
      server.serializeAttachment({ kind: 'pending', ip });
      // original: emit initial counts on connect
      this.send(server, 'online-count', this.getCountsForUser());
      await this.ensureAlarm();
      return new Response(null, { status: 101, webSocket: client });
    }

    if (url.pathname === '/update-user' && request.method === 'POST') {
      return this.updateUser(request);
    }

    return new Response('Not found', { status: 404 });
  }

  async ensureAlarm() {
    const current = await this.state.storage.getAlarm();
    if (!current) await this.state.storage.setAlarm(Date.now() + ALARM_MS);
  }

  async alarm() {
    if (this.state.getWebSockets().length > 0) {
      this.broadcastCounts();
      await this.state.storage.setAlarm(Date.now() + ALARM_MS);
    }
  }

  async identify(ws, data) {
    const prev = ws.deserializeAttachment() || {};
    let isRegistered = false;
    let isAdminSocket = false;
    let userInfo = { username: 'User', displayName: 'Guest', avatar: '', profileId: '' };

    if (data?.token) {
      try {
        await verifyJwt(data.token, this.env.JWT_SECRET);
        // original: Mongo lookup by decoded.id; here: backend /auth/me
        const base = (this.env.BACKEND_API_URL || 'https://anixo-mhz5.onrender.com').replace(/\/$/, '');
        const res = await fetch(`${base}/auth/me`, {
          headers: { Authorization: `Bearer ${data.token}` },
          signal: AbortSignal.timeout(10000),
        });
        if (!res.ok) throw new Error('Session expired');
        const body = await res.json();
        const account = body?.user || body; // backend getMe: { success, user }
        if (!account || account.isBot) throw new Error('Session expired');
        isRegistered = true;
        isAdminSocket = account.role === 'admin';
        userInfo = {
          username: account.username,
          displayName: account.displayName || account.username,
          avatar: account.avatar || '',
          profileId: account.profileId || account.username,
          userFrame: account.userFrame || null,
          userTitle: account.userTitle || null,
        };
      } catch (err) {
        console.warn('[Socket Auth] Invalid token:', err.message);
      }
    }

    if (isAdminSocket) ws.serializeAttachment({ kind: 'admin', user: userInfo, ip: prev.ip });
    else if (isRegistered) ws.serializeAttachment({ kind: 'registered', user: userInfo, ip: prev.ip });
    else ws.serializeAttachment({ kind: 'guest', ip: prev.ip });

    this.send(ws, 'online-count', this.getCountsForUser());
    this.broadcastCounts();
  }

  async webSocketMessage(ws, message) {
    if (typeof message !== 'string' || message.length > 65536) return;
    let msg;
    try { msg = JSON.parse(message); } catch { return; }
    if (msg.event === 'identify-user') await this.identify(ws, msg.data);
  }

  webSocketClose(ws) { try { ws.serializeAttachment(null); } catch {} this.broadcastCounts(); }
  webSocketError(ws) { try { ws.serializeAttachment(null); } catch {} this.broadcastCounts(); }

  // original POST /update-user, same auth, same shapes
  async updateUser(request) {
    if (!this.env.INTERNAL_SERVICE_SECRET
      || request.headers.get('authorization') !== `Bearer ${this.env.INTERNAL_SERVICE_SECRET}`) {
      return Response.json({ success: false, message: 'Unauthorized' }, { status: 401 });
    }
    let payload;
    try { payload = await request.json(); } catch {
      return Response.json({ success: false, message: 'Invalid JSON' }, { status: 400 });
    }
    try {
      const { username, displayName, avatar, profileId, userFrame, userTitle } = payload || {};
      if (!username) {
        return Response.json({ success: false, message: 'Username is required' }, { status: 400 });
      }
      let updated = false;
      for (const { ws, rec } of this.records()) {
        if ((rec.kind === 'registered' || rec.kind === 'admin') && rec.user.username === username) {
          rec.user = {
            ...rec.user,
            displayName: displayName || rec.user.displayName,
            avatar: avatar || rec.user.avatar,
            profileId: profileId || rec.user.profileId,
            userFrame: userFrame !== undefined ? userFrame : (rec.user.userFrame ?? null),
            userTitle: userTitle !== undefined ? userTitle : (rec.user.userTitle ?? null),
          };
          ws.serializeAttachment(rec);
          updated = true;
        }
      }
      if (updated) {
        for (const ws of this.state.getWebSockets()) {
          this.send(ws, 'user-updated', { username, displayName, avatar, profileId, userFrame, userTitle });
        }
        this.broadcastCounts();
        return Response.json({ success: true, message: 'User updated successfully' });
      }
      return Response.json({ success: false, message: 'User not found online' }, { status: 404 });
    } catch (error) {
      console.error('UPDATE USER ERROR:', error);
      return Response.json({ success: false, message: 'Internal server error' }, { status: 500 });
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    // original HTTP endpoints, same responses
    const cors = { 'Access-Control-Allow-Origin': '*' }; // original: cors()
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: { ...cors, 'Access-Control-Allow-Methods': 'GET,POST', 'Access-Control-Allow-Headers': 'Authorization,Content-Type' } });
    }
    if (url.pathname === '/health') {
      return Response.json({ status: 'ok', service: 'online-server' }, { headers: cors });
    }
    if (url.pathname === '/') {
      return Response.json({ status: 'ok', message: 'Anigo Online Server is running successfully!' }, { headers: cors });
    }
    const id = env.ONLINE_PRESENCE.idFromName('global');
    return env.ONLINE_PRESENCE.get(id).fetch(request);
  },
};
