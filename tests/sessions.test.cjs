const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { createApi, hashPassword } = require('../api.cjs');
const { createLocalDatabase } = require('../local-db.cjs');

test('persistent sign-in survives time and server restarts, renews the cookie, and remains revocable', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tracked-sessions-'));
  const file = path.join(directory, 'db.json');
  const realNow = Date.now;
  const start = realNow();
  let db = createLocalDatabase(file);
  let api = createApi(db, { origin: 'https://tracker.example', secure: true });
  const server = http.createServer((request, response) => api(request, response));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const call = (url, method = 'GET', body, cookie) => new Promise((resolve, reject) => {
    const request = http.request({ hostname: '127.0.0.1', port: server.address().port, path: url, method, headers: { Origin: 'https://tracker.example', 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) } }, response => {
      let content = '';
      response.on('data', chunk => content += chunk);
      response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(content), cookie: response.headers['set-cookie']?.[0] }));
    });
    request.on('error', reject);
    request.end(body === undefined ? undefined : JSON.stringify(body));
  });
  try {
    const credentials = { email: 'one@example.com', password: 'test password' };
    const registered = await call('/api/register', 'POST', credentials);
    assert.equal(registered.status, 200);
    assert.match(registered.cookie, /Max-Age=34560000; Secure/);
    assert.match(registered.cookie, /HttpOnly; SameSite=Lax/);
    const cookie = registered.cookie.split(';')[0];
    assert.equal(JSON.parse(fs.readFileSync(file)).sessions[0].expires_at, null);
    Date.now = () => start + 800 * 86400000;
    // Restart after more than two years: the server token still works.
    db = createLocalDatabase(file);
    api = createApi(db, { origin: 'https://tracker.example', secure: true });
    const session = await call('/api/session', 'GET', undefined, cookie);
    assert.equal(session.body.user.email, credentials.email);
    assert.equal(session.cookie, registered.cookie);
    const workouts = await call('/api/workouts', 'GET', undefined, cookie);
    assert.equal(workouts.status, 200);
    assert.equal(workouts.cookie, registered.cookie);
    const logout = await call('/api/logout', 'POST', {}, cookie);
    assert.match(logout.cookie, /Max-Age=0; Secure/);
    const signedOut = await call('/api/session', 'GET', undefined, cookie);
    assert.equal(signedOut.body.user, null);
    assert.equal(signedOut.cookie, undefined);
    const login = await call('/api/login', 'POST', credentials);
    assert.equal(login.status, 200);
    assert.match(login.cookie, /Max-Age=34560000/);
    db.resetPassword(credentials.email, await hashPassword('replacement password'));
    assert.equal((await call('/api/workouts', 'GET', undefined, login.cookie.split(';')[0])).status, 401);
  } finally {
    Date.now = realNow;
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('legacy session migration preserves active tokens without reviving expired tokens or changing workouts', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tracked-legacy-sessions-'));
  const file = path.join(directory, 'db.json');
  const hash = value => createHash('sha256').update(value).digest('hex');
  const state = {
    users: [{ id: 1, email: 'one@example.com', password_hash: 'unchanged' }],
    sessions: [
      { token_hash: hash('active'), user_id: 1, expires_at: Date.now() + 86400000 },
      { token_hash: hash('expired'), user_id: 1, expires_at: Date.now() - 86400000 },
    ],
    workouts: [{ user_id: 1, date: '2026-11-08', entries_json: '[]', version: 1 }],
  };
  try {
    fs.writeFileSync(file, JSON.stringify(state));
    createLocalDatabase(file);
    const migrated = JSON.parse(fs.readFileSync(file));
    assert.equal(migrated.sessions[0].expires_at, null);
    assert.equal(migrated.sessions[1].expires_at, state.sessions[1].expires_at);
    assert.deepEqual(migrated.users, state.users);
    assert.deepEqual(migrated.workouts, state.workouts);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
