import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { bodyLimit } from "hono/body-limit";
import crypto from "node:crypto";
import { getDb, queryOne } from "../lib/db.js";
import { GOAL_FOR_CATEGORY_SQL, GOALS_SNAPSHOT_SQL } from "../lib/goals.js";
import { MONTHLY_SUMMARY_SQL, transactionAudit } from "../lib/transactions.js";
import { ensureSuperadmin, hashPassword, mountAdminRoutes, needsPasswordRehash, verifyPassword } from "../lib/admin.js";
import { googleOAuthConfig, isGoogleOAuthConfigured } from "../lib/oauth.js";

const app = new Hono();

const now = () => new Date().toISOString();
const todayJakarta = () => new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Jakarta", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
const id = () => crypto.randomUUID();
const token = (bytes = 32) => crypto.randomBytes(bytes).toString("base64url");
const normEmail = (value) => String(value || "").trim().toLowerCase();
const json = (c, data, status = 200) => c.json(data, status);
const validDate = (value) => {
  const date = String(value || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const parsed = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
};

async function readJson(c) {
  let body;
  try {
    body = await c.req.json();
  } catch {
    throw new HTTPException(400, { message: "JSON tidak valid" });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HTTPException(400, { message: "JSON harus berupa objek" });
  }
  return body;
}
function cookie(c, name) {
  const raw = c.req.header("cookie") || "";
  const match = raw.match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`));
  try {
    return match ? decodeURIComponent(match[1]) : "";
  } catch {
    return "";
  }
}
function sessionCookie(c, value, maxAge = 30 * 86400) {
  const secure = new URL(c.req.url).protocol === "https:" ? "; Secure" : "";
  return `budgetku_session=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

async function currentUser(c) {
  const db = getDb(c.env.DB);
  const sid = cookie(c, "budgetku_session");
  if (!sid) return null;
  return queryOne(db, 
    `SELECT u.id,u.email,u.name,u.is_superadmin,u.status,s.expires_at
     FROM sessions s JOIN users u ON u.id=s.user_id
     WHERE s.id=? AND s.expires_at>? AND u.status='active'`,
    [sid, now()],
  );
}
async function requireUser(c) {
  const user = await currentUser(c);
  if (!user) throw new HTTPException(401, { message: "Silakan login dulu" });
  return user;
}
async function householdFor(c, user) {
  const db = getDb(c.env.DB);
  const householdId = c.req.header("x-household-id") || c.req.query("householdId");
  const args = householdId ? [householdId, user.id] : [user.id];
  return queryOne(db, 
    householdId
      ? `SELECT h.*,m.role FROM households h
         JOIN household_members m ON m.household_id=h.id
         WHERE h.id=? AND m.user_id=?`
      : `SELECT h.*,m.role FROM households h
         JOIN household_members m ON m.household_id=h.id
         WHERE m.user_id=? ORDER BY h.created_at LIMIT 1`,
    args,
  );
}
async function requireHousehold(c, user) {
  const household = await householdFor(c, user);
  if (!household) throw new HTTPException(403, { message: "Tidak punya akses household" });
  return household;
}
function validMoney(value, minimum = 0) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum;
}
async function recordLoginAttempt(db, c, email) {
  const key = crypto.createHash('sha256').update(`${c.req.header('cf-connecting-ip') || 'local'}:${email}`).digest('hex');
  const nowMs = Date.now(), expiry = nowMs - 15 * 60 * 1000;
  await db.execute({ sql: `INSERT INTO login_rate_limits(key,window_started,attempts) VALUES(?,?,1)
    ON CONFLICT(key) DO UPDATE SET window_started=CASE WHEN window_started<? THEN excluded.window_started ELSE window_started END,
    attempts=CASE WHEN window_started<? THEN 1 ELSE attempts+1 END`, args: [key, nowMs, expiry, expiry] });
  if (Number((await queryOne(db, 'SELECT attempts FROM login_rate_limits WHERE key=?', [key]))?.attempts) > 10) throw new HTTPException(429, { message: 'Terlalu banyak percobaan login. Coba lagi 15 menit lagi.' });
  return key;
}
function goalFields(body, existing = {}) {
  const name = body.name === undefined ? existing.name : body.name;
  const target = body.target === undefined ? existing.target : body.target;
  const initial = body.initial_balance === undefined ? existing.current ?? 0 : body.initial_balance;
  const date = body.target_date === undefined ? existing.target_date ?? null : body.target_date;
  const purpose = body.purpose === undefined ? existing.purpose ?? "general" : body.purpose;
  if (typeof name !== "string" || !name.trim() || name.trim().length > 60 || !validMoney(target, 1) || !validMoney(initial) || !["general", "emergency"].includes(purpose) || (date !== null && date !== "" && (typeof date !== "string" || !validDate(date)))) {
    throw new HTTPException(400, { message: "Nama goal wajib diisi, target harus lebih dari nol, dan saldo awal harus nominal rupiah bulat non-negatif." });
  }
  return { name: name.trim(), target, initial, date: date || null, purpose };
}
async function validateOwnedRows(db, table, rows, householdId) {
  const ids = rows.map((row) => row?.id);
  if (ids.some((value) => typeof value !== "string") || new Set(ids).size !== ids.length) {
    throw new HTTPException(400, { message: "ID tidak valid / duplikat" });
  }
  const result = await db.execute({
    sql: `SELECT id FROM ${table} WHERE household_id=? AND id IN (${ids.map(() => "?").join(",")})`,
    args: [householdId, ...ids],
  });
  if (result.rows.length !== ids.length) throw new HTTPException(400, { message: "Data bukan milik household aktif" });
}
function gmailTokenKey(env) {
  const key = Buffer.from(String(env.GMAIL_TOKEN_ENCRYPTION_KEY || ''), 'base64');
  if (key.length !== 32) throw new Error('GMAIL_TOKEN_ENCRYPTION_KEY harus berupa key base64 32-byte.');
  return key;
}
function encryptGmailToken(value, env) {
  const nonce = crypto.randomBytes(12); const cipher = crypto.createCipheriv('aes-256-gcm', gmailTokenKey(env), nonce);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return `enc:v1:${nonce.toString('base64url')}:${cipher.getAuthTag().toString('base64url')}:${ciphertext.toString('base64url')}`;
}
function decryptGmailToken(value, env) {
  if (!String(value).startsWith('enc:v1:')) return JSON.parse(value);
  const [, , nonce, tag, ciphertext] = String(value).split(':'); const decipher = crypto.createDecipheriv('aes-256-gcm', gmailTokenKey(env), Buffer.from(nonce, 'base64url'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return JSON.parse(Buffer.concat([decipher.update(Buffer.from(ciphertext, 'base64url')), decipher.final()]).toString('utf8'));
}
async function gmailToken(db, userId, env) {
  const row = await queryOne(db, "SELECT token_json FROM gmail_tokens WHERE user_id=?", [userId]);
  return row ? decryptGmailToken(row.token_json, env) : null;
}
async function saveGmailToken(db, userId, value, env) {
  await db.execute({
    sql: `INSERT INTO gmail_tokens(user_id,token_json,updated_at) VALUES(?,?,?)
          ON CONFLICT(user_id) DO UPDATE SET token_json=excluded.token_json,updated_at=excluded.updated_at`,
    args: [userId, encryptGmailToken(value, env), now()],
  });
}
async function exchangeCode(c, code) {
  const config = await googleOAuthConfig(getDb(c.env.DB), c.env, c.req.url);
  if (!isGoogleOAuthConfigured(config)) throw new HTTPException(400, { message: 'Integrasi Gmail belum diatur di Settings' });
  const params = new URLSearchParams({
    client_id: config.clientId,
    client_secret: config.clientSecret,
    code,
    grant_type: "authorization_code",
    redirect_uri: config.redirectUri,
  });
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params,
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error_description || data.error || "Token exchange gagal");
  return { ...data, expires_at: Date.now() + (data.expires_in || 3600) * 1000 };
}
async function gmailAccess(c, userId) {
  const db = getDb(c.env.DB);
  const config = await googleOAuthConfig(db, c.env, c.req.url);
  if (!isGoogleOAuthConfigured(config)) throw new HTTPException(400, { message: 'Integrasi Gmail belum diatur di Settings' });
  let saved = await gmailToken(db, userId, c.env);
  if (!saved) throw new Error("Gmail belum terkoneksi");
  if (saved.expires_at && saved.expires_at > Date.now() + 60000) return saved.access_token;
  if (!saved.refresh_token) return saved.access_token;
  const params = new URLSearchParams({
    client_id: config.clientId,
    client_secret: config.clientSecret,
    refresh_token: saved.refresh_token,
    grant_type: "refresh_token",
  });
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params,
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error_description || "Refresh token gagal");
  saved = { ...saved, ...data, expires_at: Date.now() + (data.expires_in || 3600) * 1000 };
  await saveGmailToken(db, userId, saved, c.env);
  return saved.access_token;
}
const decodeBase64Url = (value) => Buffer.from(String(value || "").replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
function flattenParts(part, output = []) {
  if (!part) return output;
  if (part.body?.data) output.push(decodeBase64Url(part.body.data));
  for (const child of part.parts || []) flattenParts(child, output);
  return output;
}
function stripHtml(value = "") {
  return value
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}
function parseMoney(text = "") {
  const values = [];
  const patterns = [
    /(?:Rp\.?\s*)(\d{1,3}(?:[.\s]\d{3})+(?:,\d{1,2})?|\d{4,})(?!\d)/gi,
    /(?:IDR\s*)(\d{1,3}(?:[.,\s]\d{3})+(?:[.,]\d{1,2})?|\d{4,})(?!\d)/gi,
  ];
  for (const pattern of patterns) {
    let match;
    while ((match = pattern.exec(text))) {
      const amount = Number(match[1].replace(/[.\s]/g, "").replace(/,\d{1,2}$/, ""));
      if (Number.isFinite(amount) && amount >= 1000 && amount <= 1000000000) values.push(amount);
    }
  }
  return values.length ? Math.max(...values) : null;
}
const headerValue = (headers, name) => headers.find((header) => header.name?.toLowerCase() === name.toLowerCase())?.value || "";

async function initialize(c, next) {
  c.header("Cache-Control", "no-store");
  c.header("X-Content-Type-Options", "nosniff");
  if (c.env?.DB) await ensureSuperadmin(getDb(c.env.DB), c.env);
  await next();
}
app.use("/api/*", initialize);
app.use("/auth/*", initialize);
app.use("/health", initialize);
// Binary uploads are capped at 1 MB by their own endpoints. The transport cap
// leaves room for multipart and base64 overhead without allowing large payloads.
app.use("*", bodyLimit({ maxSize: 1500000, onError: (c) => json(c, { error: "Payload terlalu besar. Maksimum unggahan 1 MB." }, 413) }));
app.use("*", async (c, next) => {
  if (!["GET", "HEAD", "OPTIONS"].includes(c.req.method)) {
    const origin = c.req.header("origin");
    if (origin && origin !== new URL(c.req.url).origin) return json(c, { error: "Origin tidak diizinkan" }, 403);
  }
  await next();
});
app.onError((error, c) => {
  if (error instanceof HTTPException) return json(c, { error: error.message }, error.status);
  const message = String(error.message || "");
  if (message.includes("GOAL_BALANCE_NEGATIVE")) return json(c, { error: "Saldo goal tidak cukup pada tanggal transaksi. Koreksi ini juga tidak boleh membuat pencairan berikutnya minus." }, 409);
  if (message.includes("GOAL_INITIAL_LOCKED")) return json(c, { error: "Saldo awal terkunci setelah ada riwayat. Gunakan setoran, pencairan, atau koreksi transaksi terkait." }, 409);
  if (message.includes("INVALID_GOAL")) return json(c, { error: "Goal tidak valid atau bukan milik keluarga ini" }, 400);
  if (message.includes("DEBT_PAYMENT_EXCEEDS_REMAINING")) return json(c, { error: "Pembayaran melebihi sisa hutang/piutang. Muat ulang data lalu coba lagi." }, 409);
  if (message.includes("DEBT_PAYMENT_MUST_SETTLE")) return json(c, { error: "Catatan ini wajib dilunasi sekali bayar." }, 409);
  if (message.includes("DEBT_PAYMENT_INVALID")) return json(c, { error: "Catatan hutang/piutang tidak valid." }, 409);
  console.error("BudgetKu API gagal:", error.code || error.name, error.message);
  return json(c, { error: "Permintaan gagal. Silakan coba lagi." }, 500);
});
app.notFound((c) => json(c, { error: "Endpoint tidak ditemukan" }, 404));

app.get("/health", (c) => json(c, { ok: true, db: "d1" }));

app.post("/api/auth/login", async (c) => {
  const db = getDb(c.env.DB);
  const body = await readJson(c);
  const password = String(body.password || "");
  if (!password || password.length > 1024) return json(c, { error: "Email atau password salah" }, 401);
  const email = normEmail(body.email);
  const rateKey = await recordLoginAttempt(db, c, email);
  const user = await queryOne(db, "SELECT * FROM users WHERE email=?", [email]);
  if (!user || user.status !== "active" || !verifyPassword(password, user.password_hash)) return json(c, { error: "Email atau password salah" }, 401);
  await db.execute({ sql: 'DELETE FROM login_rate_limits WHERE key=?', args: [rateKey] });
  if (needsPasswordRehash(user.password_hash)) {
    await db.execute({ sql: "UPDATE users SET password_hash=? WHERE id=?", args: [hashPassword(body.password), user.id] });
  }
  const sessionId = token();
  await db.execute({
    sql: "INSERT INTO sessions(id,user_id,expires_at) VALUES(?,?,?)",
    args: [sessionId, user.id, new Date(Date.now() + 30 * 86400000).toISOString()],
  });
  c.header("Set-Cookie", sessionCookie(c, sessionId));
  return json(c, { ok: true });
});

app.put("/api/account/password", async (c) => {
  const user = await requireUser(c);
  const db = getDb(c.env.DB);
  const body = await readJson(c);
  const currentPassword = body.currentPassword;
  const nextPassword = body.password;
  if (typeof currentPassword !== "string" || currentPassword.length > 1024 || typeof nextPassword !== "string" || nextPassword.length < 12 || nextPassword.length > 1024) {
    return json(c, { error: "Password baru minimal 12 karakter" }, 400);
  }
  const saved = await queryOne(db, "SELECT password_hash FROM users WHERE id=?", [user.id]);
  if (!verifyPassword(currentPassword, saved.password_hash)) return json(c, { error: "Password saat ini tidak cocok" }, 400);
  await db.batch([
    { sql: "UPDATE users SET password_hash=? WHERE id=?", args: [hashPassword(nextPassword), user.id] },
    { sql: "DELETE FROM sessions WHERE user_id=? AND id!=?", args: [user.id, cookie(c, "budgetku_session")] },
  ]);
  return json(c, { ok: true });
});

app.post("/api/auth/logout", async (c) => {
  const db = getDb(c.env.DB);
  const sessionId = cookie(c, "budgetku_session");
  if (sessionId) await db.execute({ sql: "DELETE FROM sessions WHERE id=?", args: [sessionId] });
  c.header("Set-Cookie", sessionCookie(c, "", 0));
  return json(c, { ok: true });
});

app.get("/api/me", async (c) => {
  const db = getDb(c.env.DB);
  const user = await requireUser(c);
  if (!user) return;
  const result = await db.execute({
    sql: `SELECT h.id,h.name,m.role FROM households h
          JOIN household_members m ON m.household_id=h.id
          WHERE m.user_id=? ORDER BY h.created_at`,
    args: [user.id],
  });
  return json(c, { user: { id: user.id, email: user.email, name: user.name, is_superadmin: Boolean(user.is_superadmin) }, households: result.rows });
});

mountAdminRoutes(app, { getDb, requireUser, requireHousehold, readJson });

app.get("/api/snapshot", async (c) => {
  const db = getDb(c.env.DB);
  const user = await requireUser(c);
  if (!user) return;
  const household = await requireHousehold(c, user);
  if (!household) return;
  const today = todayJakarta();
  const month = c.req.query("month") || today.slice(0, 7);
  if (!validDate(`${month}-01`)) return json(c, { error: "Bulan tidak valid" }, 400);
  const monthEnd = new Date(`${month}-01T00:00:00Z`);
  monthEnd.setUTCMonth(monthEnd.getUTCMonth() + 1, 0);
  const asOf = monthEnd.toISOString().slice(0, 10) < today ? monthEnd.toISOString().slice(0, 10) : today;
  const [members, categories, transactions, goals, monthlySummary, assets, debts] = await Promise.all([
    db.execute({ sql: `SELECT u.id,u.name,u.email,m.role FROM household_members m JOIN users u ON u.id=m.user_id WHERE m.household_id=? ORDER BY m.joined_at`, args: [household.id] }),
    db.execute({ sql: "SELECT id,name,pct,sort_order FROM categories WHERE household_id=? ORDER BY sort_order", args: [household.id] }),
    db.execute({ sql: `SELECT t.*,u.name AS created_by_name,c.name AS category_name,g.name AS goal_name FROM transactions t JOIN users u ON u.id=t.user_id LEFT JOIN categories c ON c.id=t.category_id AND c.household_id=t.household_id LEFT JOIN goals g ON g.id=t.goal_id AND g.household_id=t.household_id WHERE t.household_id=? AND t.tx_date>=? AND t.tx_date<=? ORDER BY tx_date DESC,created_at DESC,t.id DESC`, args: [household.id, `${month}-01`, asOf] }),
    db.execute({ sql: GOALS_SNAPSHOT_SQL, args: [asOf, household.id] }),
    db.execute({ sql: MONTHLY_SUMMARY_SQL, args: [household.id, asOf] }),
    db.execute({ sql: "SELECT id,name,asset_type,acquisition_cost,current_value,acquired_at FROM assets WHERE household_id=? AND disposed_at IS NULL ORDER BY acquired_at DESC,created_at DESC", args: [household.id] }),
    db.execute({ sql: `SELECT d.*,COALESCE(SUM(p.amount),0) AS paid_amount FROM debts d LEFT JOIN debt_payments p ON p.debt_id=d.id AND p.household_id=d.household_id WHERE d.household_id=? GROUP BY d.id ORDER BY CASE WHEN d.due_date IS NULL THEN 1 ELSE 0 END,d.due_date,d.created_at DESC`, args: [household.id] }),
  ]);
  return json(c, {
    month,
    asOf,
    household: { id: household.id, name: household.name, role: household.role, monthly_limit: household.monthly_limit, essential_monthly: household.essential_monthly, planned_income: household.planned_income, cash_opening_balance: household.cash_opening_balance, cash_opening_date: household.cash_opening_date },
    members: members.rows,
    categories: categories.rows,
    transactions: transactions.rows,
    goals: goals.rows,
    monthlySummary: monthlySummary.rows,
    assets: assets.rows,
    debts: debts.rows,
    realtime: c.env.REALTIME === "events" ? "events" : "polling",
  });
});

function debtFields(body) {
  const direction = body.direction;
  const personName = String(body.personName || '').trim();
  const principal = body.principal;
  const issuedDate = body.issuedDate;
  const dueDate = body.dueDate || null;
  const note = String(body.note || '').trim();
  const repaymentMode = body.repaymentMode === 'lump_sum' ? 'lump_sum' : 'installment';
  const evidenceKey = body.evidenceKey ? String(body.evidenceKey).trim() : null;
  if (!['payable', 'receivable'].includes(direction) || !personName || personName.length > 80 || !validMoney(principal, 1) || !validDate(issuedDate) || (dueDate && !validDate(dueDate)) || note.length > 255) throw new HTTPException(400, { message: 'Lengkapi pihak, nominal, dan tanggal dengan benar.' });
  if (direction === 'receivable' && !evidenceKey) throw new HTTPException(400, { message: 'Bukti foto atau dokumen wajib untuk piutang.' });
  return { direction, personName, principal, issuedDate, dueDate, note, repaymentMode, evidenceKey };
}

app.post('/api/debts', async (c) => {
  const user = await requireUser(c); const household = await requireHousehold(c, user); const db = getDb(c.env.DB); const debt = debtFields(await readJson(c)); const debtId = id();
  if (debt.evidenceKey && (!debt.evidenceKey.startsWith(`debt-evidence/${household.id}/`) || !(await c.env.EVIDENCE.head(debt.evidenceKey)))) throw new HTTPException(400, { message: 'Bukti dokumen tidak ditemukan.' });
  await db.batch([
    { sql: 'INSERT INTO debts(id,household_id,created_by,direction,person_name,principal,issued_date,due_date,note,repayment_mode,evidence_key,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)', args: [debtId, household.id, user.id, debt.direction, debt.personName, debt.principal, debt.issuedDate, debt.dueDate, debt.note, debt.repaymentMode, debt.evidenceKey, now()] },
    { sql: 'INSERT INTO debt_audit(id,household_id,debt_id,actor_id,action,amount,created_at) VALUES(?,?,?,?,?,?,?)', args: [id(), household.id, debtId, user.id, 'create', debt.principal, now()] },
  ]);
  return json(c, { id: debtId }, 201);
});

app.post('/api/debt-evidence', async (c) => {
  const user = await requireUser(c); const household = await requireHousehold(c, user);
  const form = await c.req.formData(); const file = form.get('file');
  if (!(file instanceof File)) throw new HTTPException(400, { message: 'Pilih foto atau dokumen bukti.' });
  const types = new Set(['image/jpeg', 'image/png', 'image/webp', 'application/pdf']);
  if (!types.has(file.type) || file.size < 16 || file.size > 1024 * 1024) throw new HTTPException(400, { message: 'Bukti harus JPG, PNG, WebP, atau PDF dengan ukuran maksimal 1 MB.' });
  const bytes = new Uint8Array(await file.arrayBuffer());
  const signatures = {
    'image/jpeg': bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff,
    'image/png': bytes.slice(0, 8).every((value, index) => value === [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a][index]),
    'image/webp': new TextDecoder().decode(bytes.slice(0, 4)) === 'RIFF' && new TextDecoder().decode(bytes.slice(8, 12)) === 'WEBP',
    'application/pdf': new TextDecoder().decode(bytes.slice(0, 5)) === '%PDF-',
  };
  if (!signatures[file.type]) throw new HTTPException(400, { message: 'Isi bukti tidak sesuai dengan format file.' });
  const key = `debt-evidence/${household.id}/${id()}`;
  await c.env.EVIDENCE.put(key, bytes, { httpMetadata: { contentType: file.type, contentDisposition: `inline; filename="${file.name.replace(/["\\]/g, '_')}"` } });
  return json(c, { key });
});

app.get('/api/debt-evidence/:id', async (c) => {
  const user = await requireUser(c); const db = getDb(c.env.DB);
  const debt = await queryOne(db, `SELECT d.evidence_key FROM debts d JOIN household_members m ON m.household_id=d.household_id WHERE d.id=? AND m.user_id=?`, [c.req.param('id'), user.id]);
  if (!debt?.evidence_key) throw new HTTPException(404, { message: 'Bukti tidak ditemukan.' });
  const object = await c.env.EVIDENCE.get(debt.evidence_key);
  if (!object) throw new HTTPException(404, { message: 'Bukti tidak ditemukan.' });
  c.header('Content-Type', object.httpMetadata?.contentType || 'application/octet-stream'); c.header('Content-Disposition', object.httpMetadata?.contentDisposition || 'inline'); c.header('Cache-Control', 'private, no-store');
  return c.body(object.body);
});

app.post('/api/debts/:id/payments', async (c) => {
  const user = await requireUser(c); const household = await requireHousehold(c, user); const db = getDb(c.env.DB); const body = await readJson(c);
  const debt = await queryOne(db, `SELECT d.*,COALESCE(SUM(p.amount),0) AS paid_amount FROM debts d LEFT JOIN debt_payments p ON p.debt_id=d.id WHERE d.id=? AND d.household_id=? GROUP BY d.id`, [c.req.param('id'), household.id]);
  const amount = body.amount; const paidDate = body.paidDate; const note = String(body.note || '').trim();
  if (!debt) throw new HTTPException(404, { message: 'Catatan hutang/piutang tidak ditemukan.' });
  if (household.role !== 'owner' && debt.created_by !== user.id) throw new HTTPException(403, { message: 'Hanya pencatat atau owner yang dapat mencatat pembayaran.' });
  const remaining = Number(debt.principal) - Number(debt.paid_amount);
  if (!validMoney(amount, 1) || amount > remaining || !validDate(paidDate) || note.length > 255) throw new HTTPException(400, { message: 'Pembayaran melebihi sisa atau data tidak valid.' });
  if (debt.repayment_mode === 'lump_sum' && amount !== remaining) throw new HTTPException(400, { message: 'Piutang ini disetel wajib lunas sekali bayar.' });
  await db.batch([
    { sql: 'INSERT INTO debt_payments(id,debt_id,household_id,created_by,amount,paid_date,note,created_at) VALUES(?,?,?,?,?,?,?,?)', args: [id(), debt.id, household.id, user.id, amount, paidDate, note, now()] },
    { sql: 'INSERT INTO debt_audit(id,household_id,debt_id,actor_id,action,amount,created_at) VALUES(?,?,?,?,?,?,?)', args: [id(), household.id, debt.id, user.id, 'payment', amount, now()] },
  ]);
  return json(c, { ok: true });
});

app.delete('/api/debts/:id', async (c) => {
  const user = await requireUser(c); const household = await requireHousehold(c, user); const db = getDb(c.env.DB);
  const debt = await queryOne(db, 'SELECT id,evidence_key,created_by FROM debts WHERE id=? AND household_id=?', [c.req.param('id'), household.id]);
  if (!debt) throw new HTTPException(404, { message: 'Catatan hutang/piutang tidak ditemukan.' });
  if (household.role !== 'owner' && debt.created_by !== user.id) throw new HTTPException(403, { message: 'Hanya pencatat atau owner yang dapat menghapus catatan.' });
  await db.batch([
    { sql: 'INSERT INTO debt_audit(id,household_id,debt_id,actor_id,action,amount,created_at) VALUES(?,?,?,?,?,?,?)', args: [id(), household.id, debt.id, user.id, 'delete', null, now()] },
    { sql: 'DELETE FROM debt_payments WHERE debt_id=? AND household_id=?', args: [debt.id, household.id] },
    { sql: 'DELETE FROM debts WHERE id=? AND household_id=?', args: [debt.id, household.id] },
  ]);
  if (debt.evidence_key) await c.env.EVIDENCE.delete(debt.evidence_key);
  return json(c, { ok: true });
});

async function saveTransaction(c) {
  const db = getDb(c.env.DB);
  const user = await requireUser(c);
  const household = await requireHousehold(c, user);
  const editingId = c.req.param("id");
  const existing = editingId ? await queryOne(db, "SELECT * FROM transactions WHERE id=? AND household_id=?", [editingId, household.id]) : null;
  if (editingId && !existing) return json(c, { error: "Transaksi tidak ditemukan" }, 404);
  if (existing && household.role !== "owner" && existing.user_id !== user.id) return json(c, { error: "Hanya pencatat transaksi atau owner yang bisa mengoreksi transaksi" }, 403);
  const body = await readJson(c);
  if (editingId && (!Number.isSafeInteger(body.version) || body.version !== Number(existing.version || 0))) {
    return json(c, { error: "Transaksi telah berubah atau memakai versi lama. Muat ulang sebelum mengoreksi." }, 409);
  }
  const type = body.type;
  const amount = body.amount;
  const note = String(body.note || "").trim();
  const date = String(body.date || "");
  const externalRef = editingId ? existing.external_ref : String(body.externalRef || "").trim();
  if (!["income", "expense"].includes(type) || !validMoney(amount, 1) || !note || note.length > 255 || !validDate(date)) {
    return json(c, { error: "Transaksi tidak valid. Cek tanggal, nominal, dan catatan." }, 400);
  }
  if (externalRef && externalRef.length > 128) return json(c, { error: "Referensi eksternal terlalu panjang" }, 400);
  if (date > todayJakarta()) return json(c, { error: "Tanggal masih di masa depan. Pembukuan ini hanya mencatat uang yang benar-benar sudah masuk atau keluar." }, 400);
  if (!editingId && externalRef) {
    const duplicate = await queryOne(db, "SELECT id FROM transactions WHERE household_id=? AND external_ref=?", [household.id, externalRef]);
    if (duplicate) return json(c, { ok: true, id: duplicate.id, duplicate: true });
  }
  const categoryId = type === "income" ? null : String(body.categoryId || "").trim() || null;
  if (categoryId) {
    const category = await queryOne(db, "SELECT id FROM categories WHERE id=? AND household_id=?", [categoryId, household.id]);
    if (!category) return json(c, { error: "Kategori tidak valid" }, 400);
  }
  if (body.goalId != null && typeof body.goalId !== "string") return json(c, { error: "Goal tidak valid" }, 400);
  let goalId = typeof body.goalId === "string" ? body.goalId.trim() || null : null;
  if (type === "expense" && body.goalId === undefined && categoryId) {
    goalId = (await queryOne(db, GOAL_FOR_CATEGORY_SQL, [categoryId, household.id]))?.id || null;
  }
  if (goalId && !(await queryOne(db, "SELECT id FROM goals WHERE id=? AND household_id=?", [goalId, household.id]))) {
    return json(c, { error: "Goal tidak valid" }, 400);
  }
  const assetInput = body.asset && typeof body.asset === "object" ? body.asset : null;
  if (assetInput && (type !== "expense" || goalId || typeof assetInput.name !== "string" || !assetInput.name.trim() || assetInput.name.trim().length > 80 || !["household", "vehicle", "property", "electronics", "investment"].includes(assetInput.type || "household"))) {
    return json(c, { error: "Pembelian aset harus berupa pengeluaran biasa dengan nama dan jenis aset yang valid." }, 400);
  }
  const assetId = assetInput ? id() : existing?.asset_id || null;
  if (goalId && type === "income") {
    const balance = await queryOne(db,
      `SELECT g.current + COALESCE(SUM(CASE WHEN t.type='expense' THEN t.amount ELSE -t.amount END), 0) AS available
       FROM goals g
       LEFT JOIN transactions t ON t.goal_id=g.id AND t.household_id=g.household_id AND (? IS NULL OR t.id != ?)
       WHERE g.id=? AND g.household_id=?
       GROUP BY g.id`,
      [editingId, editingId, goalId, household.id],
    );
    if (amount > Number(balance?.available || 0)) {
      return json(c, { error: "Nominal pencairan melebihi saldo tabungan yang tersedia." }, 400);
    }
  }
  const paidBy = String(body.paidBy || "shared").trim();
  if (paidBy !== "shared") {
    const member = await queryOne(db, "SELECT user_id FROM household_members WHERE household_id=? AND user_id=?", [household.id, paidBy]);
    if (!member) return json(c, { error: "Member pembayaran tidak valid" }, 400);
  }
  const receiptUrl = body.receiptUrl === undefined ? existing?.receipt_url || null : body.receiptUrl ? String(body.receiptUrl).trim() : null;
  if (receiptUrl && receiptUrl !== existing?.receipt_url) {
    const receiptId = receiptUrl.match(/^\/api\/receipts\/([a-zA-Z0-9_-]+)$/)?.[1];
    if (!receiptId || !(await queryOne(db, "SELECT id FROM receipts WHERE id=? AND household_id=?", [receiptId, household.id]))) {
      return json(c, { error: "Nota tidak valid" }, 400);
    }
  }
  const nextVersion = Number(existing?.version || 0) + 1;
  const nextTransaction = {
    id: editingId || id(), household_id: household.id, user_id: existing?.user_id || user.id, type, amount, note,
    category_id: categoryId, goal_id: goalId, asset_id: assetId, tx_date: date, need: type === "income" || goalId || assetId ? 0 : body.need ? 1 : 0,
    paid_by: paidBy, receipt_url: receiptUrl, source: existing?.source || String(body.source || "manual").slice(0, 32),
    external_ref: externalRef || null, version: nextVersion,
  };
  if (editingId) {
    const statements = [
      ...(assetInput ? [{ sql: "INSERT INTO assets(id,household_id,name,asset_type,acquisition_cost,current_value,acquired_at,created_at) VALUES(?,?,?,?,?,?,?,?)", args: [assetId, household.id, assetInput.name.trim(), assetInput.type || "household", amount, amount, date, now()] }] : []),
      transactionAudit({ id: id(), householdId: household.id, transactionId: editingId, actorId: user.id, action: "update", version: Number(existing.version || 0), after: nextTransaction, createdAt: now() }),
      { sql: "UPDATE transactions SET type=?,amount=?,note=?,category_id=?,goal_id=?,asset_id=?,tx_date=?,need=?,paid_by=?,receipt_url=?,version=? WHERE id=? AND household_id=? AND version=?", args: [type, amount, note, categoryId, goalId, assetId, date, nextTransaction.need, paidBy, receiptUrl, nextVersion, editingId, household.id, Number(existing.version || 0)] },
    ];
    const result = await db.batch(statements);
    if (!result.at(-1).rowsAffected) return json(c, { error: "Transaksi telah berubah. Muat ulang sebelum mencoba lagi." }, 409);
    return json(c, { ok: true, id: editingId });
  }
  const transactionId = nextTransaction.id;
  const statement = {
    sql: `INSERT INTO transactions(id,household_id,user_id,type,amount,note,category_id,goal_id,asset_id,tx_date,need,source,paid_by,receipt_url,external_ref,created_at,version)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    args: [transactionId, household.id, user.id, type, amount, note, categoryId, goalId, assetId, date, nextTransaction.need, nextTransaction.source, paidBy, receiptUrl, externalRef || null, now(), 0],
  };
  statement.sql += " ON CONFLICT DO NOTHING";
  const created = assetInput
    ? (await db.batch([
      { sql: "INSERT INTO assets(id,household_id,name,asset_type,acquisition_cost,current_value,acquired_at,created_at) VALUES(?,?,?,?,?,?,?,?)", args: [assetId, household.id, assetInput.name.trim(), assetInput.type || "household", amount, amount, date, now()] },
      statement,
    ]))[1]
    : await db.execute(statement);
  if (!created.rowsAffected && externalRef) {
    const existing = await queryOne(db, "SELECT id FROM transactions WHERE household_id=? AND external_ref=?", [household.id, externalRef]);
    if (existing) return json(c, { ok: true, id: existing.id, duplicate: true });
  }
  return json(c, { ok: true, id: transactionId });
}
app.post("/api/transactions", saveTransaction);
app.put("/api/transactions/:id", saveTransaction);

app.get("/api/transactions/:id/history", async (c) => {
  const db = getDb(c.env.DB);
  const household = await requireHousehold(c, await requireUser(c));
  const history = await db.execute({
    sql: `SELECT audit.action,audit.before_json,audit.after_json,audit.created_at,users.name AS actor_name
      FROM transaction_audit audit LEFT JOIN users ON users.id=audit.actor_id
      WHERE audit.household_id=? AND audit.transaction_id=? ORDER BY audit.created_at DESC,audit.id DESC`,
    args: [household.id, c.req.param("id")],
  });
  return json(c, { history: history.rows });
});

app.delete("/api/transactions/:id", async (c) => {
  const db = getDb(c.env.DB);
  const user = await requireUser(c);
  const household = await requireHousehold(c, user);
  const existing = await queryOne(db, "SELECT * FROM transactions WHERE id=? AND household_id=?", [c.req.param("id"), household.id]);
  if (!existing) return json(c, { error: "Transaksi tidak ditemukan" }, 404);
  if (household.role !== "owner" && existing.user_id !== user.id) return json(c, { error: "Hanya pencatat transaksi atau owner yang bisa menghapus transaksi" }, 403);
  const version = c.req.query("version");
  if (!/^\d+$/.test(version || "") || Number(version) !== existing.version) return json(c, { error: "Versi transaksi berubah. Muat ulang sebelum menghapus." }, 409);
  const result = await db.batch([
    transactionAudit({ id: id(), householdId: household.id, transactionId: c.req.param("id"), actorId: user.id, action: "delete", version: Number(existing.version || 0), createdAt: now() }),
    { sql: "DELETE FROM transactions WHERE id=? AND household_id=? AND version=?", args: [c.req.param("id"), household.id, Number(existing.version || 0)] },
  ]).then((items) => items[1]);
  if (!result.rowsAffected) return json(c, { error: "Transaksi telah berubah. Muat ulang sebelum menghapus." }, 409);
  return json(c, { ok: true });
});

app.put("/api/categories", async (c) => {
  const db = getDb(c.env.DB);
  const user = await requireUser(c);
  const household = await requireHousehold(c, user);
  const body = await readJson(c);
  const categories = Array.isArray(body.categories) ? body.categories : [];
  if (!categories.length || categories.length > 50) return json(c, { error: "Kategori tidak valid" }, 400);
  await validateOwnedRows(db, "categories", categories, household.id);
  if (categories.some((item) => typeof item.name !== "string" || !item.name.trim() || item.name.length > 60 || typeof item.pct !== "number" || !Number.isFinite(item.pct) || item.pct < 0 || item.pct > 100)) {
    return json(c, { error: "Alokasi kategori harus berada di antara 0% dan 100%" }, 400);
  }
  const savedCategories = await db.execute({ sql: "SELECT id,pct FROM categories WHERE household_id=?", args: [household.id] });
  const replacements = new Map(categories.map((item) => [item.id, item.pct]));
  const totalPct = savedCategories.rows.reduce((sum, item) => sum + (replacements.get(item.id) ?? Number(item.pct)), 0);
  if (totalPct > 100 + 1e-8) {
    return json(c, { error: "Total alokasi budget kategori tidak boleh melebihi 100%" }, 400);
  }
  const statements = categories.map((item, sortOrder) => ({
    sql: "UPDATE categories SET name=?,pct=?,sort_order=? WHERE id=? AND household_id=?",
    args: [String(item.name).trim(), Number(item.pct), sortOrder, item.id, household.id],
  }));
  await db.batch(statements);
  return json(c, { ok: true });
});

app.post("/api/goals", async (c) => {
  const db = getDb(c.env.DB);
  const user = await requireUser(c);
  const household = await requireHousehold(c, user);
  const goal = goalFields(await readJson(c));
  const goalId = id();
  const created = await db.execute({
    sql: `INSERT INTO goals(id,household_id,name,target,current,target_date,purpose,sort_order)
      SELECT ?,?,?,?,?,?,?,COALESCE(MAX(sort_order),-1)+1 FROM goals WHERE household_id=?
      HAVING COUNT(*)<50 AND NOT EXISTS (SELECT 1 FROM goals WHERE household_id=? AND lower(trim(name))=lower(?))`,
    args: [goalId, household.id, goal.name, goal.target, goal.initial, goal.date, goal.purpose, household.id, household.id, goal.name],
  });
  if (!created.rowsAffected) return json(c, { error: "Nama goal sudah dipakai atau batas 50 goal sudah tercapai" }, 409);
  return json(c, { ok: true, id: goalId }, 201);
});

app.get("/api/goals/:id/deposits", async (c) => {
  const db = getDb(c.env.DB);
  const user = await requireUser(c);
  if (!user) return;
  const household = await requireHousehold(c, user);
  if (!household) return;
  const goalId = c.req.param("id");
  const goal = await queryOne(db, "SELECT id FROM goals WHERE id=? AND household_id=?", [goalId, household.id]);
  if (!goal) return json(c, { error: "Goal tidak ditemukan" }, 404);
  const deposits = await db.execute({
    sql: `SELECT t.id,t.amount,t.note,t.tx_date,u.name AS created_by_name
      FROM transactions t JOIN users u ON u.id=t.user_id
      WHERE t.household_id=? AND t.goal_id=? AND t.type='expense'
      ORDER BY t.tx_date DESC,t.created_at DESC,t.id DESC LIMIT 60`,
    args: [household.id, goalId],
  });
  return json(c, { deposits: deposits.rows });
});

app.put("/api/goals/:id", async (c) => {
  const db = getDb(c.env.DB);
  const user = await requireUser(c);
  const household = await requireHousehold(c, user);
  const goalId = c.req.param("id");
  const existing = await queryOne(db, "SELECT * FROM goals WHERE id=? AND household_id=?", [goalId, household.id]);
  if (!existing) return json(c, { error: "Goal tidak ditemukan" }, 404);
  const goal = goalFields(await readJson(c), existing);
  const updated = await db.execute({
    sql: `UPDATE goals SET name=?,target=?,current=?,target_date=?,purpose=? WHERE id=? AND household_id=?
      AND NOT EXISTS (SELECT 1 FROM goals WHERE household_id=? AND id<>? AND lower(trim(name))=lower(?))`,
    args: [goal.name, goal.target, goal.initial, goal.date, goal.purpose, goalId, household.id, household.id, goalId, goal.name],
  });
  if (!updated.rowsAffected) return json(c, { error: "Nama goal sudah dipakai" }, 409);
  return json(c, { ok: true });
});

app.delete("/api/goals/:id", async (c) => {
  const db = getDb(c.env.DB);
  const user = await requireUser(c);
  const household = await requireHousehold(c, user);
  const goalId = c.req.param("id");
  const deleted = await db.execute({
    sql: `DELETE FROM goals WHERE id=? AND household_id=? AND current=0
      AND NOT EXISTS (SELECT 1 FROM transactions WHERE goal_id=goals.id AND household_id=goals.household_id)`,
    args: [goalId, household.id],
  });
  if (!deleted.rowsAffected) {
    const existing = await queryOne(db, "SELECT id FROM goals WHERE id=? AND household_id=?", [goalId, household.id]);
    return json(c, { error: existing ? "Goal bersaldo atau berisi riwayat setoran tidak bisa dihapus. Riwayat dan klasifikasi tabungan harus tetap terjaga." : "Goal tidak ditemukan" }, existing ? 409 : 404);
  }
  return json(c, { ok: true });
});

app.put("/api/goals", async (c) => {
  const db = getDb(c.env.DB);
  const user = await requireUser(c);
  const household = await requireHousehold(c, user);
  const body = await readJson(c);
  const goals = Array.isArray(body.goals) ? body.goals : [];
  if (!goals.length || goals.length > 50) return json(c, { error: "Goals tidak valid" }, 400);
  await validateOwnedRows(db, "goals", goals, household.id);
  const savedGoals = await db.execute({ sql: "SELECT * FROM goals WHERE household_id=?", args: [household.id] });
  const existingById = new Map(savedGoals.rows.map((goal) => [goal.id, goal]));
  const updates = new Map(goals.map((item) => [item.id, goalFields(item, existingById.get(item.id))]));
  const names = savedGoals.rows.map((goal) => (updates.get(goal.id)?.name || goal.name).trim().toLocaleLowerCase("id-ID"));
  if (new Set(names).size !== names.length) return json(c, { error: "Nama goal sudah dipakai" }, 409);
  const statements = goals.map((item, sortOrder) => {
    const goal = updates.get(item.id);
    return {
      sql: "UPDATE goals SET name=?,target=?,current=?,target_date=?,purpose=?,sort_order=? WHERE id=? AND household_id=?",
      args: [goal.name, goal.target, goal.initial, goal.date, goal.purpose, sortOrder, item.id, household.id],
    };
  });
  await db.batch(statements);
  return json(c, { ok: true });
});

app.put("/api/household", async (c) => {
  const db = getDb(c.env.DB);
  const user = await requireUser(c);
  const household = await requireHousehold(c, user);
  if (household.role !== "owner") return json(c, { error: "Hanya owner yang bisa mengubah pengaturan household" }, 403);
  const body = await readJson(c);
  const name = String(body.name ?? household.name).trim();
  const monthlyLimit = body.monthlyLimit ?? household.monthly_limit;
  const essentialMonthly = body.essentialMonthly ?? household.essential_monthly;
  const plannedIncome = body.plannedIncome ?? household.planned_income;
  const cashOpeningBalance = body.cashOpeningBalance ?? household.cash_opening_balance;
  const cashOpeningDate = body.cashOpeningDate === undefined ? household.cash_opening_date : String(body.cashOpeningDate || '').trim() || null;
  if (!name || name.length > 100 || !validMoney(monthlyLimit) || !validMoney(essentialMonthly) || !validMoney(plannedIncome) || !validMoney(cashOpeningBalance) || (cashOpeningDate && !validDate(cashOpeningDate))) {
    return json(c, { error: "Settings tidak valid" }, 400);
  }
  await db.execute({ sql: "UPDATE households SET name=?,monthly_limit=?,essential_monthly=?,planned_income=?,cash_opening_balance=?,cash_opening_date=? WHERE id=?", args: [name, monthlyLimit, essentialMonthly, plannedIncome, cashOpeningBalance, cashOpeningDate, household.id] });
  return json(c, { ok: true });
});

app.post("/api/invites", async (c) => {
  const db = getDb(c.env.DB);
  const user = await requireUser(c);
  const household = await requireHousehold(c, user);
  if (household.role !== "owner") return json(c, { error: "Hanya owner yang bisa membuat invite" }, 403);
  const inviteToken = token(18);
  const expiresAt = new Date(Date.now() + 7 * 86400000).toISOString();
  await db.execute({ sql: "INSERT INTO invites(token,household_id,created_by,expires_at) VALUES(?,?,?,?)", args: [inviteToken, household.id, user.id, expiresAt] });
  return json(c, { token: inviteToken, expiresAt, joinPath: `/?join=${encodeURIComponent(inviteToken)}` });
});

app.post("/api/invites/:token/join", async (c) => {
  const db = getDb(c.env.DB);
  const user = await requireUser(c);
  const inviteToken = String(c.req.param("token") || "").trim();
  const invite = await queryOne(db, "SELECT * FROM invites WHERE token=?", [inviteToken]);
  if (invite?.used_by === user.id) return json(c, { ok: true, householdId: invite.household_id });
  if (!invite || invite.used_by || invite.expires_at <= now()) return json(c, { error: "Invite tidak valid / sudah kedaluwarsa" }, 400);
  const member = await queryOne(db, "SELECT user_id FROM household_members WHERE household_id=? AND user_id=?", [invite.household_id, user.id]);
  if (member) return json(c, { ok: true, householdId: invite.household_id });
  const joinedAt = now();
  const result = await db.batch([
    { sql: "UPDATE invites SET used_by=? WHERE token=? AND used_by IS NULL AND expires_at>?", args: [user.id, inviteToken, joinedAt] },
    { sql: "INSERT OR IGNORE INTO household_members(household_id,user_id,role,joined_at) SELECT household_id,?,'member',? FROM invites WHERE token=? AND used_by=? AND expires_at>?", args: [user.id, joinedAt, inviteToken, user.id, joinedAt] },
  ]);
  if (!result[0].rowsAffected) return json(c, { error: "Invite sudah dipakai / kedaluwarsa" }, 400);
  return json(c, { ok: true, householdId: invite.household_id });
});

app.post("/api/receipts", async (c) => {
  const db = getDb(c.env.DB);
  const user = await requireUser(c);
  const household = await requireHousehold(c, user);
  const body = await readJson(c);
  const dataUrl = String(body.dataUrl || "");
  const match = dataUrl.match(/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/);
  if (!match) return json(c, { error: "Format gambar tidak didukung" }, 400);
  const bytes = Buffer.from(match[2], "base64");
  if (bytes.length > 1024 * 1024) return json(c, { error: "Maksimum ukuran nota 1 MB" }, 413);
  const signatures = {
    "image/png": bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")),
    "image/jpeg": bytes.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex")),
    "image/webp": bytes.subarray(0, 4).toString() === "RIFF" && bytes.subarray(8, 12).toString() === "WEBP",
  };
  if (bytes.length < 16 || bytes.toString("base64") !== match[2] || !signatures[match[1]]) return json(c, { error: "Gambar nota tidak valid" }, 400);
  const receiptId = id();
  await db.execute({ sql: "INSERT INTO receipts(id,household_id,data_url,created_at) VALUES(?,?,?,?)", args: [receiptId, household.id, dataUrl, now()] });
  return json(c, { ok: true, url: `/api/receipts/${receiptId}` });
});

app.get("/api/receipts/:id", async (c) => {
  const db = getDb(c.env.DB);
  const user = await requireUser(c);
  const receipt = await queryOne(db, `SELECT r.data_url FROM receipts r
    JOIN household_members m ON m.household_id=r.household_id
    WHERE r.id=? AND m.user_id=?`, [c.req.param("id"), user.id]);
  if (!receipt) return json(c, { error: "Nota tidak ditemukan" }, 404);
  const match = receipt.data_url.match(/^data:(image\/(?:png|jpeg|webp));base64,(.+)$/);
  if (!match) return json(c, { error: "Nota tidak valid" }, 500);
  c.header("Content-Type", match[1]);
  c.header("Cache-Control", "private, no-store");
  return c.body(Buffer.from(match[2], "base64"));
});

app.get("/api/gmail/status", async (c) => {
  const db = getDb(c.env.DB);
  const user = await requireUser(c);
  if (!user) return;
  const config = await googleOAuthConfig(db, c.env, c.req.url);
  const configured = isGoogleOAuthConfigured(config);
  return json(c, { configured, connected: configured && Boolean(await gmailToken(db, user.id, c.env)) });
});

app.get("/auth/google", async (c) => {
  const db = getDb(c.env.DB);
  const user = await requireUser(c);
  if (!user) return;
  const config = await googleOAuthConfig(db, c.env, c.req.url);
  if (!isGoogleOAuthConfigured(config)) return c.text("Google OAuth belum diatur. Buka Settings sebagai superadmin.", 400);
  const state = token(24);
  await db.execute({ sql: "INSERT INTO oauth_states(state,user_id,expires_at) VALUES(?,?,?)", args: [state, user.id, new Date(Date.now() + 10 * 60000).toISOString()] });
  const params = new URLSearchParams({ client_id: config.clientId, redirect_uri: config.redirectUri, response_type: "code", access_type: "offline", prompt: "consent", include_granted_scopes: "true", scope: "https://www.googleapis.com/auth/gmail.readonly", state });
  c.header("Location", `https://accounts.google.com/o/oauth2/v2/auth?${params}`);
  return c.body(null, 302);
});

app.get("/auth/google/callback", async (c) => {
  const db = getDb(c.env.DB);
  const user = await requireUser(c);
  const state = c.req.query("state") || "";
  const savedState = await queryOne(db, "SELECT * FROM oauth_states WHERE state=?", [state]);
  if (!savedState || savedState.user_id !== user.id || new Date(savedState.expires_at) <= new Date()) return c.text("OAuth state tidak valid", 400);
  const consumed = await db.execute({ sql: "DELETE FROM oauth_states WHERE state=? AND user_id=?", args: [state, user.id] });
  if (!consumed.rowsAffected) return c.text("OAuth state sudah dipakai", 400);
  try {
    const exchanged = await exchangeCode(c, c.req.query("code") || "");
    const previous = (await gmailToken(db, savedState.user_id, c.env)) || {};
    await saveGmailToken(db, savedState.user_id, { ...previous, ...exchanged }, c.env);
    c.header("Location", "/?gmail=connected");
    return c.body(null, 302);
  } catch (error) {
    return c.text(`Gmail connect gagal: ${error.message}`, 500);
  }
});

app.post("/api/gmail/disconnect", async (c) => {
  const db = getDb(c.env.DB);
  const user = await requireUser(c);
  if (!user) return;
  await db.execute({ sql: "DELETE FROM gmail_tokens WHERE user_id=?", args: [user.id] });
  return json(c, { ok: true });
});

app.get("/api/gmail/candidates", async (c) => {
  const db = getDb(c.env.DB);
  const user = await requireUser(c);
  if (!user) return;
  try {
    const accessToken = await gmailAccess(c, user.id);
    const days = Math.min(Math.max(Number(c.req.query("days") || 30), 1), 365);
    const query = `newer_than:${days}d (receipt OR invoice OR payment OR transaction OR tagihan OR pembayaran OR order OR purchase OR kwitansi)`;
    const listResponse = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=20&q=${encodeURIComponent(query)}`, { headers: { Authorization: `Bearer ${accessToken}` } });
    const list = await listResponse.json();
    if (!listResponse.ok) throw new Error(list.error?.message || "Gmail list gagal");
    const items = [];
    for (const message of (list.messages || []).slice(0, 20)) {
      const messageResponse = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${message.id}?format=full`, { headers: { Authorization: `Bearer ${accessToken}` } });
      const data = await messageResponse.json();
      if (!messageResponse.ok) continue;
      const payload = data.payload || {};
      const headers = payload.headers || [];
      const subject = headerValue(headers, "Subject");
      const from = headerValue(headers, "From");
      const rawDate = headerValue(headers, "Date");
      const text = `${subject} ${data.snippet || ""} ${stripHtml(flattenParts(payload).join(" ").slice(0, 120000))}`;
      const amount = parseMoney(text);
      if (amount) items.push({ id: message.id, subject, from, date: rawDate ? new Date(rawDate).toISOString() : now(), amount, snippet: (data.snippet || "").slice(0, 180) });
    }
    return json(c, { query, count: items.length, items });
  } catch (error) {
    return json(c, { error: error.message }, 500);
  }
});

export default app;
export { app };
