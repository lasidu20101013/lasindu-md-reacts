/* ============================================================
   persist.js — optional external persistence (no volume needed)
   If DATABASE_URL is set (e.g. a Railway PostgreSQL), the WhatsApp
   auth files + store.json are backed up to the DB and restored on
   boot, so pairing survives redeploys without a Railway volume.
   If DATABASE_URL is absent, it does nothing (local files only).
   ============================================================ */
const fs = require('fs');
const path = require('path');

let pool = null, DATA_DIR = null, backupTimer = null;

async function initPersist(dataDir) {
  DATA_DIR = dataDir;
  if (!process.env.DATABASE_URL) { console.log('[persist] no DATABASE_URL — local files only (pairing resets on redeploy)'); return; }
  let Pool;
  try { ({ Pool } = require('pg')); } catch (e) { console.error('[persist] pg not installed'); return; }
  pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false }, connectionTimeoutMillis: 8000 });
  await pool.query('CREATE TABLE IF NOT EXISTS dilo_backup (id text primary key, data text, updated_at bigint)');
  const res = await pool.query('SELECT data FROM dilo_backup WHERE id = $1', ['snapshot']);
  if (res.rows.length) {
    try {
      const files = JSON.parse(res.rows[0].data);
      let n = 0;
      for (const rel in files) {
        const full = path.join(DATA_DIR, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, Buffer.from(files[rel], 'base64'));
        n++;
      }
      console.log('[persist] restored ' + n + ' files from database');
    } catch (e) { console.error('[persist] restore failed: ' + e.message); }
  } else {
    console.log('[persist] database ready (no backup yet)');
  }
}

function collectFiles(dir, base, out) {
  if (!fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    const st = fs.statSync(full);
    if (st.isDirectory()) collectFiles(full, base, out);
    else if (st.size < 2 * 1024 * 1024) out[path.relative(base, full)] = fs.readFileSync(full).toString('base64');
  }
}

function scheduleBackup() {
  if (!pool) return;
  clearTimeout(backupTimer);
  backupTimer = setTimeout(async () => {
    try {
      const out = {};
      collectFiles(path.join(DATA_DIR, 'wa_auth'), DATA_DIR, out); // WhatsApp auth
      const storeFile = path.join(DATA_DIR, 'store.json');
      if (fs.existsSync(storeFile)) out['store.json'] = fs.readFileSync(storeFile).toString('base64');
      await pool.query(
        'INSERT INTO dilo_backup (id, data, updated_at) VALUES ($1, $2, $3) ON CONFLICT (id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at',
        ['snapshot', JSON.stringify(out), Date.now()]
      );
    } catch (e) { console.error('[persist] backup failed: ' + e.message); }
  }, 4000);
}

module.exports = { initPersist, scheduleBackup };
