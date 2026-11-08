const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createHash } = require('node:crypto');
const { createLocalDatabase } = require('../local-db.cjs');
const { createLocalRecovery } = require('../local-recovery.cjs');
const { createApi, hashPassword, verifyPassword } = require('../api.cjs');

test('local recovery requires an unexpired one-time link, preserves workouts and other users, and revokes old sessions', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tracked-recovery-'));
  const dataFile = path.join(directory, 'db.json');
  const resetFile = path.join(directory, 'password-reset.json');
  const db = createLocalDatabase(dataFile);
  const oldHash = await hashPassword('old password');
  const otherHash = await hashPassword('other password');
  await db.execute('INSERT INTO users (email, password_hash) VALUES (?, ?)', ['one@example.com', oldHash]);
  await db.execute('INSERT INTO users (email, password_hash) VALUES (?, ?)', ['two@example.com', otherHash]);
  await db.execute('INSERT INTO sessions', ['old-session', 1]);
  await db.execute('INSERT INTO sessions', ['other-session', 2]);
  await db.execute('INSERT INTO workouts', [1, '2026-11-08', '[{"name":"Squat"}]']);
  const before = JSON.parse(fs.readFileSync(dataFile));
  const origin = 'http://localhost:5173';
  const handler = createLocalRecovery(db, origin, resetFile);
  const api = createApi(db, { origin });
  const server = http.createServer((request, response) => request.url.startsWith('/api/') ? api(request, response) : handler(request, response));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const token = 'ab'.repeat(32);
  const resetPath = `/local-password-reset/${token}`;
  const record = { email: 'one@example.com', origin, tokenHash: createHash('sha256').update(token).digest('hex'), expires: Date.now() + 60000 };
  const call = (url, method = 'GET', data, requestOrigin = origin, type = 'application/x-www-form-urlencoded') => new Promise((resolve, reject) => {
    const request = http.request({ hostname: '127.0.0.1', port: server.address().port, path: url, method, headers: { Origin: requestOrigin, 'Content-Type': type } }, response => {
      let body = '';
      response.on('data', chunk => body += chunk);
      response.on('end', () => resolve({ status: response.statusCode, body, headers: response.headers }));
    });
    request.on('error', reject);
    request.end(data);
  });
  try {
    assert.equal((await call(resetPath)).status, 404);
    fs.writeFileSync(resetFile, JSON.stringify({ ...record, expires: 1 }));
    assert.equal((await call(resetPath)).status, 404);
    fs.writeFileSync(resetFile, JSON.stringify(record));
    assert.equal((await call(`/local-password-reset/${'cd'.repeat(32)}`)).status, 404);
    const page = await call(resetPath);
    assert.equal(page.status, 200);
    assert.equal(page.headers['cache-control'], 'no-store');
    assert.equal(page.headers['referrer-policy'], 'same-origin');
    const passwordForm = 'password=new+password&confirmation=new+password';
    assert.equal((await call(resetPath, 'POST', passwordForm, 'http://evil.example')).status, 403);
    assert.equal((await call(resetPath, 'POST', passwordForm, 'null')).status, 403);
    assert.equal((await call(resetPath, 'POST', 'password=new&confirmation=wrong')).status, 400);
    assert.equal((await call(resetPath, 'POST', 'x'.repeat(4097))).status, 413);
    assert.equal(JSON.parse(fs.readFileSync(dataFile)).users[0].password_hash, oldHash);
    const success = await call(resetPath, 'POST', passwordForm);
    assert.equal(success.status, 200);
    assert.match(success.body, /Local password updated/);
    assert.equal((await call(resetPath, 'POST', passwordForm)).status, 404);
    const after = JSON.parse(fs.readFileSync(dataFile));
    assert.deepEqual(after.workouts, before.workouts);
    assert.deepEqual(after.users[1], before.users[1]);
    assert.deepEqual(after.sessions, before.sessions.filter(session => session.user_id !== 1));
    assert.equal(await verifyPassword('new password', after.users[0].password_hash), true);
    assert.equal(await verifyPassword('old password', after.users[0].password_hash), false);
    const login = password => call('/api/login', 'POST', JSON.stringify({ email: record.email, password }), origin, 'application/json');
    assert.equal((await login('old password')).status, 401);
    assert.equal((await login('new password')).status, 200);
    assert.equal(await verifyPassword('new password', JSON.parse(fs.readFileSync(dataFile)).users[0].password_hash), true);
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
