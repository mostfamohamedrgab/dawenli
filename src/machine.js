/* ===================== الربط بالماكينة (content-os) =====================
   دوّنلي هو المكان الوحيد اللي المستخدم بيسجّل فيه فلوسه. لو الحركة تبع مشروع برمجي موجود
   في تاب «الشغل» في الماكينة، بتتقيّد هناك كمان على المشروع لوحدها — من غير ما يكرر الكلام.

   - الماكينة شغّالة على نفس السيرفر؛ الطلبات من 127.0.0.1 مباشرة بتعدّي من غير تسجيل دخول.
   - الحركة هناك الـ id بتاعها fdw<id دوّنلي> — نفس نظام النقل القديم، فإعادة الإرسال مابتكرّرش.
   - لو نفس الدفعة اتقيّدت هناك بالإيد قبل كده (من الويب/تليجرام) بنربط بيها بدل ما نكرّر.
   - لو الماكينة مقفولة، القيد بيفضل مستني (machine_sync = null) وبيتبعت في المحاولة الجاية. */

import { config } from "./config.js";
import { getFinance, markFinanceSynced, financePendingMachine, normCurKey } from "./db.js";
import { workOn, getProject } from "./work.js";
import { workList } from "./workpage.js";

export const machineOn = (userId) => !!config.machineUrl && Number(userId) === config.machineUserId;

async function call(method, path, body) {
  const res = await fetch(config.machineUrl + path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(6000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) throw new Error(`${method} ${path} → ${res.status} ${data.error || ""}`.trim());
  return data;
}

/* ===== المشاريع ===== */

// المشاريع بقت في دوّنلي نفسه (تاب «💼 الشغل» — src/work.js). المشاريع اللي اتنقلت من الماكينة
// محتفظة بنفس الـ id (machine = 1) فدفعاتها لسه بتتبعت هناك؛ أي مشروع جديد اتعمل في دوّنلي مالوش
// مكان في الماكينة فقيوده بتفضل هنا بس. الاسم machineProjects فاضل عشان باقي الكود.
export async function machineProjects(userId) {
  if (!workOn(userId)) return [];
  // نفس أرقام صفحة المشاريع بالظبط (الإجمالي بالتطويرات، المحصّل، الباقي)
  const w = workList(userId);
  const nz = (s) => String(s || "").replace(/\s+/g, "");
  const auto = new Set((w.staff || []).filter((s) => (s.rules || []).length).map((s) => nz(s.name)));
  const list = w.deals
    // المؤرشف و«✓ تم» بيفضلوا هنا عشان أي دفعة أو مصروف جديد عليهم يتسجّل عادي
    .filter((d) => d.stage !== "lost")
    .map((d) => ({
      id: d.id, title: d.title || "", client: d.client_name || "", stage: d.stage, currency: d.currency || "EGP",
      value: Number(d.value) || 0, collected: Number(d.collected) || 0, due: Number(d.due) || 0,
      monthly: d.billing === "monthly" ? Number(d.monthly) || 0 : 0, source: d.source || "",
      team: String(d.team || "").slice(0, 120),
      team_auto: String(d.team || "").split(/[،,]/).map((x) => x.trim()).filter((x) => x && auto.has(nz(x))).join("، "),
      note: [d.done_at ? "✅ تم (خلص)" : +d.archived ? "📦 مؤرشف" : "", String(d.note || "").slice(0, 80)].filter(Boolean).join(" · "),
    }));
  // «مصاريف الشغل العامة» (deal_id = general) كأنها مشروع: اشتراكات الأدوات (Claude/ChatGPT/
  // Cursor…)، السيرفرات، الدومينات، إعلانات فيسبوك — مصاريف شغل مش تبع مشروع واحد.
  list.push({ id: "general", title: "🧰 مصاريف الشغل العامة", client: "", stage: "won", currency: "EGP",
    value: 0, collected: 0, monthly: 0, team: "", team_auto: "", general: true, machine: true,
    note: "اشتراك Claude دايمًا — وأي مصروف شغل عام تاني بعد ما المستخدم يأكّد إنه للشغل" });
  return list;
}

/* ===== التحويل لعملة المشروع ===== */

const CUR = { USD: "$", EGP: "ج" };
function toDealCurrency(amount, currency, dealCurrency) {
  const from = normCurKey(currency || "جنيه");
  const to = normCurKey(dealCurrency || "EGP");
  const rate = config.machineUsdRate;
  const shown = `${Number(amount).toLocaleString("en-US")}${CUR[from] || " " + (currency || from)}`;
  if (from === to) return { amount, conv: "" };
  if (from === "USD" && to === "EGP") return { amount: Math.round(amount * rate * 100) / 100, conv: ` (${shown} بسعر ${rate})` };
  if (from === "EGP" && to === "USD") return { amount: Math.round((amount / rate) * 100) / 100, conv: ` (${shown} بسعر ${rate})` };
  return { amount, conv: ` (${shown} — من غير تحويل)` }; // عملة ملهاش سعر عندنا: نقيّدها زي ما هي ونوضّح
}

const dayDiff = (a, b) => Math.abs(new Date(`${a}T00:00:00Z`) - new Date(`${b}T00:00:00Z`)) / 86400000;

/* ===== المزامنة ===== */

// بيبعت قيد واحد للماكينة حسب حالته: مربوط بمشروع → يتقيّد/يتحدّث هناك، اتفك ربطه → يتشال من المشروع.
// بيرجّع { ok, existing?, machineId?, error? } — مابيرميش أخطاء.
export async function syncFinance(userId, financeId) {
  // الماكينة اتشال منها الفلوس (١٧ أكتوبر ٢٠٢٦) — من غير MACHINE_URL القيد بيفضل في دوّنلي وده كفاية
  if (!machineOn(userId)) return { ok: true, local: true };
  const f = getFinance(userId, financeId);
  if (!f) return { ok: false, error: "missing" };
  if (!f.project_id && !f.machine_id) return { ok: true }; // مالوش علاقة بالماكينة أصلًا
  // machine_id = "skip": قيد قديم اتربط بمشروع وقت النقل/من تاب الشغل وهو متقيّد في الماكينة بطريقة تانية
  // (عربون/دفعة بالإيد) — بيتحسب في دوّنلي بس ومابيتبعتش عشان مايتكرّرش هناك
  if (f.machine_id === "skip") {
    markFinanceSynced(userId, f.id, "skip");
    return { ok: true, local: true };
  }
  // مشروع اتعمل في دوّنلي ومش موجود في الماكينة → القيد بيفضل هنا بس (ولو كان متقيّد هناك على
  // مشروع تاني قبل كده، يتشال من هناك زي فك الربط)
  const local = f.project_id && f.project_id !== "general" && !getProject(userId, f.project_id)?.machine;
  try {
    if (!f.project_id || local) {
      // اتفك الربط: اللي احنا عملناه يتمسح، واللي هو كاتبه بإيده يفضل بس من غير مشروع
      if (f.machine_id?.startsWith("fdw")) await call("DELETE", `/api/finance?id=${encodeURIComponent(f.machine_id)}`);
      else if (f.machine_id) await call("POST", "/api/finance", { ...(await machineRow(f.machine_id)), deal_id: "" });
      markFinanceSynced(userId, f.id, null);
      return { ok: true, ...(local ? { local: true } : {}) };
    }

    const deal = (await machineProjects(userId)).find((d) => d.id === f.project_id);
    const { amount, conv } = toDealCurrency(Number(f.amount), f.currency, deal?.currency);

    // أول مرة: لو نفس الدفعة متقيّدة هناك بالإيد (نفس المشروع والاتجاه والمبلغ في حدود ٣ أيام) → نربط بيها بس
    if (!f.machine_id) {
      const fin = await call("GET", "/api/finance");
      const same = (fin.rows || []).find(
        (r) => r.deal_id === f.project_id && r.kind === f.direction && !String(r.id).startsWith("fdw")
          && Math.abs(Number(r.amount) - amount) < 1 && dayDiff(r.dt, f.entry_date) <= 3
      );
      if (same) {
        markFinanceSynced(userId, f.id, same.id);
        return { ok: true, existing: true, machineId: same.id };
      }
    }

    const machineId = f.machine_id || `fdw${f.id}`;
    const category = f.direction === "income" ? "دفعة"
      : /مرتب|راتب|salary/i.test(f.note || "") ? "مرتبات" // مرتب حد من فريق المشروع
      : f.project_id === "general" ? (/إعلان|اعلان|فيس|facebook|ads/i.test(f.note || "") ? "إعلانات" : "أدوات واشتراكات")
      : f.category && f.category !== "أخرى" ? f.category : "مصروف";
    await call("POST", "/api/finance", {
      id: machineId,
      dt: f.entry_date,
      kind: f.direction,
      amount,
      category,
      note: `${f.note || ""}${conv} · من دوّنلي`.trim(),
      deal_id: f.project_id,
    });
    markFinanceSynced(userId, f.id, machineId);
    return { ok: true, machineId };
  } catch (e) {
    console.error(`⚠️ مزامنة القيد #${financeId} مع الماكينة فشلت:`, e.message);
    return { ok: false, error: e.message };
  }
}

async function machineRow(id) {
  const fin = await call("GET", "/api/finance");
  const r = (fin.rows || []).find((x) => x.id === id);
  if (!r) throw new Error(`الحركة ${id} مش موجودة في الماكينة`);
  return r;
}

// القيد اتمسح من دوّنلي → اللي احنا عملناه في الماكينة يتمسح معاه (اللي متكتب بالإيد هناك مانلمسوش)
export async function forgetFinance(userId, row) {
  if (!machineOn(userId) || !row?.machine_id?.startsWith("fdw")) return;
  try {
    await call("DELETE", `/api/finance?id=${encodeURIComponent(row.machine_id)}`);
  } catch (e) {
    console.error(`⚠️ مسح ${row.machine_id} من الماكينة فشل:`, e.message);
  }
}

// يبعت أي قيود مستنية (الماكينة كانت مقفولة، أو اتعدّلت من الواجهة)
let syncing = false;
export async function syncPending(userId = config.machineUserId) {
  if (!machineOn(userId) || syncing) return;
  syncing = true;
  try {
    for (const id of financePendingMachine(userId)) await syncFinance(userId, id);
  } finally {
    syncing = false;
  }
}

export function startMachineSync() {
  if (!config.machineUrl || !config.machineUserId) return;
  console.log(`🔗 الربط بالماكينة شغّال (${config.machineUrl}) للمستخدم #${config.machineUserId}`);
  setTimeout(() => syncPending().catch(() => {}), 15_000);
  setInterval(() => syncPending().catch(() => {}), 10 * 60_000);
}
