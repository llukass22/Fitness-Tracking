const fs = require('node:fs');
const path = require('node:path');

async function connectDatabase() {
  for (const key of ['DB_HOST', 'DB_USER', 'DB_PASSWORD', 'DB_NAME']) {
    if (!process.env[key]) throw new Error(`Missing ${key}. See .env.example and README.md.`);
  }
  const pool = require('mysql2/promise').createPool({
    host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME,
    connectionLimit: 5, charset: 'utf8mb4', timezone: 'Z',
  });
  const schema = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  try {
    for (const sql of schema.split(';').filter(sql => sql.trim())) await pool.query(sql);
    // CREATE TABLE IF NOT EXISTS does not migrate existing installations.
    const [columns] = await pool.query("SHOW COLUMNS FROM sessions LIKE 'expires_at'");
    if (columns[0].Null === 'NO') await pool.query('ALTER TABLE sessions MODIFY COLUMN expires_at DATETIME NULL DEFAULT NULL');
    await pool.execute('DELETE FROM sessions WHERE expires_at <= UTC_TIMESTAMP()');
    // Preserve current sign-ins without reviving already-expired sessions.
    await pool.execute('UPDATE sessions SET expires_at = NULL WHERE expires_at IS NOT NULL');
    return pool;
  } catch (error) {
    await pool.end();
    throw error;
  }
}
module.exports = { connectDatabase };
