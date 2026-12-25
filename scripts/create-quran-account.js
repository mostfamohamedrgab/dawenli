// سكربت إداري: يعمل حساب «محفظة قرآن» منفصل — بيدخل بإيميل وكلمة سر، ومايشوفش غير صفحة /quran.
//
// الاستخدام (جوه مجلد المشروع على السيرفر):
//   node scripts/create-quran-account.js <email> "<الاسم>"
// كلمة السر بتتولّد عشوائي وبتظهر مرة واحدة بس على الشاشة (مش بتتحفظ في أي ملف).
// لو الإيميل موجود قبل كده كحساب محفظة، بيولّد له كلمة سر جديدة (والأجهزة القديمة بتخرج).

import Database from "better-sqlite3";
import crypto from "node:crypto";
import "dotenv/config";

const db = new Database(process.env.DB_PATH || "./data/dawenli.db", { fileMustExist: true });
const scrypt = (pw, salt) => crypto.scryptSync(String(pw), salt, 64);
const hashPassword = (pw) => { const salt = crypto.randomBytes(16).toString("hex"); return `${salt}:${scrypt(pw, salt).toString("hex")}`; };

const [emailArg, nameArg] = process.argv.slice(2);
const email = String(emailArg || "").trim().toLowerCase();
if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { console.error('الاستخدام: node scripts/create-quran-account.js <email> "<الاسم>"'); process.exit(1); }

// كلمة سر سهلة تتكتب على الموبايل: حروف وأرقام من غير الحروف اللي بتتلخبط (0/O, 1/l/I)
const ABC = "abcdefghjkmnpqrstuvwxyz23456789";
const pw = Array.from(crypto.randomBytes(12), (b) => ABC[b % ABC.length]).join("").replace(/(.{4})(?!$)/g, "$1-");

const old = db.prepare(`SELECT * FROM users WHERE email = ?`).get(email);
const kind = old && db.prepare(`SELECT value FROM app_settings WHERE key = ?`).get(`acct_type:${old.id}`)?.value;
if (old && kind !== "quran") { console.error("❌ الإيميل ده مستخدم لحساب تاني (مش محفظة). اختار إيميل غيره."); process.exit(1); }

const id = db.transaction(() => {
  if (old) { db.prepare(`UPDATE users SET password_hash = ?, name = COALESCE(?, name) WHERE id = ?`).run(hashPassword(pw), nameArg || null, old.id); return old.id; }
  const r = db.prepare(`INSERT INTO users (created_at, name, is_owner, email, password_hash) VALUES (?, ?, 0, ?, ?)`)
    .run(new Date().toISOString(), nameArg || "محفظة القرآن", email, hashPassword(pw));
  db.prepare(`INSERT OR REPLACE INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)`).run(`acct_type:${r.lastInsertRowid}`, "quran", new Date().toISOString());
  return Number(r.lastInsertRowid);
})();

console.log(`✅ حساب المحفظة جاهز (id ${id})`);
console.log(`   الإيميل:   ${email}`);
console.log(`   كلمة السر: ${pw}`);
console.log(`   الدخول:    https://dawenli.com/login`);
