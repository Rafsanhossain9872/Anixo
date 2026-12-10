// Local parity harness: in-memory Mongo + wrangler dev (workerd) + route checks.
// Usage: node test/parity.mjs
import { MongoMemoryServer } from 'mongodb-memory-server';
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const mongo = await MongoMemoryServer.create();
const uri = mongo.getUri('tenzora_test');
fs.writeFileSync('.dev.vars', [
  `MONGO_URI=${uri}`,
  'JWT_SECRET=local-test-secret-not-real',
  'INTERNAL_SERVICE_SECRET=local-internal-test',
  'CRON_SECRET=local-cron-test',
  'FRONTEND_URL=https://tenzora.pages.dev',
  '',
].join('\n'));

const dev = spawn('npx', ['wrangler', 'dev', '--port', '8799', '--ip', '127.0.0.1'], {
  stdio: ['ignore', 'pipe', 'pipe'], detached: true,
});
let log = '';
dev.stdout.on('data', (d) => { log += d; });
dev.stderr.on('data', (d) => { log += d; });

const base = 'http://127.0.0.1:8799';
async function waitReady() {
  for (let i = 0; i < 90; i++) {
    try {
      const r = await fetch(`${base}/health`);
      if (r.ok) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 2000));
  }
  return false;
}

let pass = 0, fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log(`PASS ${name}`); }
  else { fail++; console.log(`FAIL ${name} ${extra}`); }
}
async function req(method, path, body, token) {
  const r = await fetch(base + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Origin: 'https://tenzora.pages.dev',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, text, headers: r.headers };
}

try {
  check('wrangler dev ready', await waitReady(), log.slice(-500));

  const health = await req('GET', '/health');
  check('GET /health 200 ok', health.status === 200 && health.json?.status === 'ok', health.text);
  check('CORS origin echoed', health.headers.get('access-control-allow-origin') === 'https://tenzora.pages.dev');

  const root = await req('GET', '/');
  check('GET / API running', root.status === 200 && root.text.includes('API running'), root.text);

  const reg = await req('POST', '/auth/register', {
    username: 'parityuser', email: 'paritytest@gmail.com', password: 'testpass123',
  });
  check('POST /auth/register', [200, 201].includes(reg.status), `${reg.status} ${reg.text.slice(0, 200)}`);
  const token = reg.json?.token || reg.json?.data?.token;

  const login = await req('POST', '/auth/login', { email: 'paritytest@gmail.com', password: 'testpass123' });
  check('POST /auth/login (bcrypt verify in DO)', login.status === 200, `${login.status} ${login.text.slice(0, 200)}`);
  const tok = login.json?.token || token;
  check('JWT issued', typeof tok === 'string' && tok.length > 20);

  const badLogin = await req('POST', '/auth/login', { email: 'paritytest@gmail.com', password: 'wrongpass' });
  check('bad password rejected', [400, 401].includes(badLogin.status), `${badLogin.status}`);

  const me = await req('GET', '/auth/me', null, tok);
  check('GET /auth/me', me.status === 200 && JSON.stringify(me.json).includes('parityuser'), me.text.slice(0, 200));

  const meNoAuth = await req('GET', '/auth/me');
  check('GET /auth/me no token 401', meNoAuth.status === 401, `${meNoAuth.status}`);

  const wlAdd = await req('POST', '/watchlist/add', { animeId: 21, title: 'One Piece', status: 'Watching' }, tok);
  check('POST /watchlist/add', [200, 201].includes(wlAdd.status), `${wlAdd.status} ${wlAdd.text.slice(0, 200)}`);
  const wl = await req('GET', '/watchlist', null, tok);
  check('GET /watchlist has item', wl.status === 200 && JSON.stringify(wl.json).includes('21'), wl.text.slice(0, 200));

  const prog = await req('POST', '/progress/save', { animeId: 21, episode: 5, currentTime: 300, duration: 1400 }, tok);
  check('POST /progress/save', [200, 201].includes(prog.status), `${prog.status} ${prog.text.slice(0, 200)}`);
  const progGet = await req('GET', '/progress', null, tok);
  check('GET /progress', progGet.status === 200, `${progGet.status}`);

  const settings = await req('GET', '/settings', null, tok);
  check('GET /settings', settings.status === 200, `${settings.status} ${settings.text.slice(0, 150)}`);

  const notif = await req('GET', '/notifications', null, tok);
  check('GET /notifications', notif.status === 200, `${notif.status}`);

  const community = await req('GET', '/community/posts');
  check('GET /community/posts', [200, 404].includes(community.status), `${community.status}`);

  const fake = await req('GET', '/no-such-route-xyz');
  check('unknown route 404 shape', fake.status === 404, `${fake.status} ${fake.text.slice(0, 150)}`);

  const proxyBlock = await req('GET', '/api/proxy?url=http://127.0.0.1:8799/health');
  check('proxy SSRF blocked', [400, 403, 404].includes(proxyBlock.status), `${proxyBlock.status}`);

  const cronNoAuth = await req('POST', '/ai-bot/cron/reply', {});
  check('cron route rejects no secret', [401, 403].includes(cronNoAuth.status), `${cronNoAuth.status}`);

  console.log(`\nRESULT ${pass} pass, ${fail} fail`);
} finally {
  try { process.kill(-dev.pid, 'SIGKILL'); } catch {}
  await mongo.stop();
  fs.rmSync('.dev.vars', { force: true });
}
process.exit(fail ? 1 : 0);
