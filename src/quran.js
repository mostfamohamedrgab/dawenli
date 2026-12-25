/* ===================== 📖 محفظة قرآن — حساب منفصل =====================
   حساب من نوع «quran» (app_settings: acct_type:<id> = "quran") بيدخل بإيميل وكلمة سر عادي،
   بس مايشوفش غير صفحة /quran: الطلاب، دفعوا كام، فاضل كام، اشتركوا امتى، ومستواهم.
   كل البيانات مربوطة بـ owner_id = الحساب نفسه، فمحدش يشوف بيانات حد تاني،
   وحسابات المحفظة ممنوعة من أي API أو صفحة تانية في دوّنلي (الفلتر في server.js). */

import db, { getSetting } from "./db.js";

export const isQuran = (userId) => !!userId && getSetting(`acct_type:${userId}`) === "quran";

db.exec(`
  CREATE TABLE IF NOT EXISTS quran_students (
    id INTEGER PRIMARY KEY AUTOINCREMENT, owner_id INTEGER NOT NULL,
    name TEXT NOT NULL, phone TEXT, level TEXT, fee REAL DEFAULT 0,
    joined_at TEXT, note TEXT, active INTEGER DEFAULT 1, created_at TEXT
  );
  CREATE TABLE IF NOT EXISTS quran_payments (
    id INTEGER PRIMARY KEY AUTOINCREMENT, owner_id INTEGER NOT NULL, student_id INTEGER NOT NULL,
    amount REAL NOT NULL, paid_at TEXT NOT NULL, note TEXT, created_at TEXT
  );
  CREATE INDEX IF NOT EXISTS quran_students_owner ON quran_students(owner_id);
  CREATE INDEX IF NOT EXISTS quran_payments_owner ON quran_payments(owner_id, student_id);
`);

const today = () => new Date(Date.now() + 2 * 3600e3).toISOString().slice(0, 10); // توقيت مصر
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ""));
const clean = (s, n = 200) => String(s ?? "").trim().slice(0, n);
const num = (v) => { const x = Number(v); return Number.isFinite(x) && x >= 0 ? Math.round(x * 100) / 100 : 0; };

// عدد الشهور المستحقة: من شهر الاشتراك لحد الشهر الحالي (الشهر الأول بيتحسب)
function monthsDue(joined, active, stoppedAt) {
  if (!isDate(joined)) return 0;
  const end = !active && isDate(stoppedAt) ? stoppedAt : today();
  const [y1, m1] = joined.split("-").map(Number), [y2, m2] = end.split("-").map(Number);
  return Math.max(0, (y2 - y1) * 12 + (m2 - m1) + 1);
}

export function listStudents(owner) {
  const rows = db.prepare(`SELECT * FROM quran_students WHERE owner_id = ? ORDER BY active DESC, name`).all(owner);
  const pays = db.prepare(`SELECT student_id, SUM(amount) total, MAX(paid_at) last FROM quran_payments WHERE owner_id = ? GROUP BY student_id`).all(owner);
  const P = Object.fromEntries(pays.map((p) => [p.student_id, p]));
  return rows.map((s) => {
    const paid = P[s.id]?.total || 0;
    const months = monthsDue(s.joined_at, s.active, s.stopped_at);
    const due = months * (s.fee || 0);
    return { ...s, paid, last_paid: P[s.id]?.last || null, months, due, remaining: Math.max(0, due - paid), extra: Math.max(0, paid - due) };
  });
}

export function listPayments(owner, studentId) {
  return db.prepare(`SELECT * FROM quran_payments WHERE owner_id = ? AND student_id = ? ORDER BY paid_at DESC, id DESC`).all(owner, Number(studentId));
}

export function summary(owner) {
  const st = listStudents(owner);
  const month = today().slice(0, 7);
  const thisMonth = db.prepare(`SELECT COALESCE(SUM(amount),0) s FROM quran_payments WHERE owner_id = ? AND substr(paid_at,1,7) = ?`).get(owner, month).s;
  return {
    students: st.filter((s) => s.active).length,
    thisMonth,
    remaining: st.reduce((a, s) => a + s.remaining, 0),
    total: st.reduce((a, s) => a + s.paid, 0),
  };
}

try { db.exec(`ALTER TABLE quran_students ADD COLUMN stopped_at TEXT`); } catch {}

export function saveStudent(owner, b) {
  const name = clean(b.name, 80);
  if (!name) throw new Error("اكتبي اسم الطالب");
  const f = { name, phone: clean(b.phone, 30), level: clean(b.level, 80), fee: num(b.fee),
    joined_at: isDate(b.joined_at) ? b.joined_at : today(), note: clean(b.note, 500), active: b.active === false || b.active === 0 ? 0 : 1 };
  if (b.id) {
    const old = db.prepare(`SELECT * FROM quran_students WHERE id = ? AND owner_id = ?`).get(Number(b.id), owner);
    if (!old) throw new Error("الطالب ده مش موجود");
    const stopped = f.active ? null : old.active ? today() : old.stopped_at;
    db.prepare(`UPDATE quran_students SET name=?, phone=?, level=?, fee=?, joined_at=?, note=?, active=?, stopped_at=? WHERE id=? AND owner_id=?`)
      .run(f.name, f.phone, f.level, f.fee, f.joined_at, f.note, f.active, stopped, old.id, owner);
    return old.id;
  }
  return Number(db.prepare(`INSERT INTO quran_students (owner_id,name,phone,level,fee,joined_at,note,active,created_at) VALUES (?,?,?,?,?,?,?,?,?)`)
    .run(owner, f.name, f.phone, f.level, f.fee, f.joined_at, f.note, 1, new Date().toISOString()).lastInsertRowid);
}

export function deleteStudent(owner, id) {
  db.transaction(() => {
    db.prepare(`DELETE FROM quran_payments WHERE owner_id = ? AND student_id = ?`).run(owner, Number(id));
    db.prepare(`DELETE FROM quran_students WHERE owner_id = ? AND id = ?`).run(owner, Number(id));
  })();
}

export function addPayment(owner, b) {
  const s = db.prepare(`SELECT id FROM quran_students WHERE id = ? AND owner_id = ?`).get(Number(b.student_id), owner);
  if (!s) throw new Error("الطالب ده مش موجود");
  const amount = num(b.amount);
  if (!amount) throw new Error("اكتبي المبلغ");
  return Number(db.prepare(`INSERT INTO quran_payments (owner_id,student_id,amount,paid_at,note,created_at) VALUES (?,?,?,?,?,?)`)
    .run(owner, s.id, amount, isDate(b.paid_at) ? b.paid_at : today(), clean(b.note, 200), new Date().toISOString()).lastInsertRowid);
}

export function deletePayment(owner, id) {
  db.prepare(`DELETE FROM quran_payments WHERE owner_id = ? AND id = ?`).run(owner, Number(id));
}
