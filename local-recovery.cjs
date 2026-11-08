const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomBytes } = require('node:crypto');
const { hashPassword } = require('./api.cjs');
const resetFile = path.join(__dirname, '.local-data', 'password-reset.json');
const digest = token => createHash('sha256').update(token).digest('hex');
const escape = value => value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);

// Only mounted with local file storage; creating a link requires filesystem access.
function createLocalRecovery(db, origin, file = resetFile) {
  let busy = false;
  return async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    // no-referrer makes browsers send Origin: null on native form POSTs.
    // Keep same-origin form submissions verifiable without leaking the link cross-origin.
    response.setHeader('Referrer-Policy', 'same-origin');
    response.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
    const send = (status, content) => {
      response.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
      response.end(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Local password reset · tracked.</title><style>body{background:#f7f5ef;color:#24382b;font:18px system-ui;margin:8vh auto;padding:24px;max-width:440px}label{display:block;margin:20px 0}input,button{display:block;box-sizing:border-box;width:100%;padding:14px;font:inherit;margin-top:8px}button{background:#294835;color:white;border:0;border-radius:8px}a{color:inherit}</style>${content}</html>`);
    };
    let record;
    try { record = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return send(404, '<h1>Reset link unavailable</h1>'); }
    const token = /^\/local-password-reset\/([a-f0-9]{64})$/.exec(request.url || '')?.[1];
    if (!token || digest(token) !== record.tokenHash || !Number.isFinite(record.expires) || record.expires < Date.now() || record.origin !== origin || typeof record.email !== 'string') return send(404, '<h1>Reset link unavailable or expired</h1>');
    const form = message => `<h1>Choose a local password</h1><p>${escape(record.email)}</p><p>This updates this computer’s account. Your saved workouts are kept. Your hosted account is unchanged.</p>${message ? `<p role="alert">${escape(message)}</p>` : ''}<form method="post"><label>New password<input type="password" name="password" autocomplete="new-password" minlength="4" maxlength="128" required></label><label>Confirm new password<input type="password" name="confirmation" autocomplete="new-password" minlength="4" maxlength="128" required></label><button>Update local password</button></form>`;
    if (request.method === 'GET') return send(200, form(''));
    if (request.method !== 'POST') return send(405, '<h1>Method not allowed</h1>');
    if (request.headers.origin !== origin) return send(403, '<h1>Request origin is not allowed</h1>');
    if (!request.headers['content-type']?.startsWith('application/x-www-form-urlencoded')) return send(415, '<h1>Use the reset form</h1>');
    if (busy) return send(409, '<h1>A reset is already in progress</h1>');
    busy = true;
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        if (size > 4096) return send(413, form('Request too large.'));
        chunks.push(chunk);
      }
      const body = new URLSearchParams(Buffer.concat(chunks).toString());
      const password = body.get('password') || '';
      if (password.length < 4 || password.length > 128 || password !== body.get('confirmation')) return send(400, form('Enter matching passwords of 4–128 characters.'));
      const passwordHash = await hashPassword(password);
      // Recheck after hashing: another link may have superseded this one.
      const current = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (current.tokenHash !== record.tokenHash || current.expires < Date.now()) return send(410, '<h1>Reset link expired</h1>');
      db.resetPassword(record.email, passwordHash);
      fs.unlinkSync(file);
      console.log('Local password reset completed. Existing sessions for that account were revoked.');
      return send(200, '<h1>Local password updated</h1><p>Your workouts are preserved. Sign in with your new password.</p><p><a href="/">Return to tracked.</a></p>');
    } catch {
      return send(503, '<h1>Unable to reset the password</h1><p>Please request a new local reset link.</p>');
    } finally { busy = false; }
  };
}

if (require.main === module) {
  try {
    if (process.env.NODE_ENV === 'production' || ['DB_HOST', 'DB_USER', 'DB_PASSWORD', 'DB_NAME'].some(key => process.env[key])) throw new Error('This command is only for local file storage.');
    const email = (process.argv[2] || '').trim().toLowerCase();
    const origin = process.argv[3] || 'http://localhost:5173';
    const url = new URL(origin);
    if (url.origin !== origin || url.protocol !== 'http:') throw new Error('Provide the local app origin.');
    const state = JSON.parse(fs.readFileSync(path.join(__dirname, '.local-data', 'db.json'), 'utf8'));
    if (!state.users.some(user => user.email === email)) throw new Error('Local account not found.');
    const token = randomBytes(32).toString('hex');
    fs.writeFileSync(resetFile, JSON.stringify({ email, origin, tokenHash: digest(token), expires: Date.now() + 20 * 60 * 1000 }), { mode: 0o600 });
    console.log(`${origin}/local-password-reset/${token}`);
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
module.exports = { createLocalRecovery };
