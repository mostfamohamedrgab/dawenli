// سكربت إداري: تغيير كلمة سر مستخدم على السيرفر.
// كلمة السر بتتكتب مخفية وقت التشغيل — مش في الأمر — عشان ماتتحفظش في سجل الأوامر ولا تظهر على الشاشة.
//
// الاستخدام (جوه مجلد المشروع على السيرفر):
//   node scripts/reset-password.js            → يعرض المستخدمين
//   node scripts/reset-password.js --owner    → يغيّر كلمة سر صاحب المنصة
//   node scripts/reset-password.js <email>    → يغيّر كلمة سر مستخدم معيّن
//
// التغيير بيطرد كل الأجهزة المفتوحة على الحساب لوحده (مش محتاج restart).

import Database from "better-sqlite3";
import crypto from "node:crypto";
import readline from "node:readline";
import { Writable } from "node:stream";
import "dotenv/config";

const MIN = 12;
const db = new Database(process.env.DB_PATH || "./data/dawenli.db", { fileMustExist: true });

// نفس صيغة src/server.js: "salt:hash" — scrypt، keylen=64
const scrypt = (pw, salt) => crypto.scryptSync(String(pw), salt, 64);
function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString("hex");
  return `${salt}:${scrypt(pw, salt).toString("hex")}`;
}
function samePassword(pw, stored) {
  const [salt, hash] = String(stored || "").split(":");
  return !!hash && crypto.timingSafeEqual(Buffer.from(hash, "hex"), scrypt(pw, salt));
}
function fail(msg) {
  console.error(`❌ ${msg}`);
  process.exit(1);
}

const [target, extra] = process.argv.slice(2);
if (!target) {
  console.table(db.prepare(`SELECT id, name, email, is_owner, last_seen FROM users ORDER BY id`).all());
  console.log("الاستخدام: node scripts/reset-password.js --owner   أو   node scripts/reset-password.js <email>");
  process.exit(0);
}
if (extra) fail("ماتكتبش كلمة السر في الأمر نفسه — شغّله من غيرها وهيسألك عليها.");

const user =
  target === "--owner"
    ? db.prepare(`SELECT * FROM users WHERE is_owner = 1 AND email IS NOT NULL ORDER BY id LIMIT 1`).get()
    : db.prepare(`SELECT * FROM users WHERE email = ?`).get(target.trim().toLowerCase());
if (!user) fail("المستخدم ده مش موجود.");

const muted = new Writable({ write: (_c, _e, cb) => cb() });
const rl = readline.createInterface({ input: process.stdin, output: muted, terminal: !!process.stdin.isTTY });
const lines = rl[Symbol.asyncIterator]();
async function ask(label) {
  process.stdout.write(label);
  const { value } = await lines.next();
  process.stdout.write("\n");
  return value ?? "";
}

console.log(`الحساب: ${user.name || "-"} (${user.email}) — الكتابة مش هتظهر على الشاشة، ده طبيعي.`);
const pw = await ask(`كلمة السر الجديدة (${MIN} حرف على الأقل): `);
if (pw.length < MIN) fail(`قصيرة — لازم ${MIN} حرف على الأقل. ماتغيّرش حاجة.`);
if (samePassword(pw, user.password_hash)) fail("دي نفس كلمة السر القديمة. ماتغيّرش حاجة.");
if ((await ask("اكتبها تاني للتأكيد: ")) !== pw) fail("الاتنين مش زي بعض. ماتغيّرش حاجة.");
rl.close();

db.transaction(() => {
  db.prepare(`UPDATE users SET password_hash = ? WHERE id = ?`).run(hashPassword(pw), user.id);
  db.prepare(`DELETE FROM app_settings WHERE key = ?`).run(`pw_blocked:${user.id}`);
})();
console.log("✅ كلمة السر اتغيّرت، وكل الأجهزة القديمة خرجت. ادخل بالجديدة.");
