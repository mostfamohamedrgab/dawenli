// سكربت إداري: رابط دخول لصاحب المنصة — مرة واحدة بس، وبينتهي لوحده.
// محتاج وصول للسيرفر نفسه، ومفيش طريقة يتطلب بيها من الموقع.
//
// الاستخدام (جوه مجلد المشروع على السيرفر):
//   node scripts/login-link.js            → رابط صالح 60 دقيقة
//   node scripts/login-link.js 15         → رابط صالح 15 دقيقة
//   node scripts/login-link.js --revoke   → يلغي الرابط اللي لسه ماتستعملش
//
// رابط جديد بيلغي اللي قبله. بيتخزن الـ hash بس. وكلمة السر الموقوفة بتفضل موقوفة.

import Database from "better-sqlite3";
import crypto from "node:crypto";
import "dotenv/config";

const db = new Database(process.env.DB_PATH || "./data/dawenli.db", { fileMustExist: true });
const arg = process.argv[2];

if (arg === "--revoke") {
  const { changes } = db.prepare(`DELETE FROM app_settings WHERE key = 'login_link'`).run();
  console.log(changes ? "✅ الرابط اتلغى." : "مفيش رابط شغال.");
  process.exit(0);
}

const minutes = arg === undefined ? 60 : Number(arg);
if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) {
  console.error("❌ المدة لازم تكون من 1 لـ 1440 دقيقة.");
  process.exit(1);
}

const single = Number(process.env.SINGLE_USER_ID || 0);
const user = single
  ? db.prepare(`SELECT id FROM users WHERE id = ?`).get(single)
  : db.prepare(`SELECT id FROM users WHERE is_owner = 1 ORDER BY id LIMIT 1`).get();
if (!user) {
  console.error("❌ حساب صاحب المنصة مش موجود.");
  process.exit(1);
}

const token = crypto.randomBytes(32).toString("hex");
const hash = crypto.createHash("sha256").update(token).digest("hex");
db.prepare(
  `INSERT INTO app_settings (key, value, updated_at) VALUES ('login_link', ?, ?)
   ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
).run(JSON.stringify({ hash, userId: user.id, expiresAt: Date.now() + minutes * 60_000 }), new Date().toISOString());

console.log(`${process.env.PUBLIC_URL || "https://dawenli.com"}/login-link/${token}`);
