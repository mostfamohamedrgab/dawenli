import express from "express";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { writeFileSync, mkdirSync, unlinkSync } from "node:fs";
import { config } from "./config.js";
import {
  getUserById,
  getUserByEmail,
  createEmailUser,
  setUserOwner,
  countLoginableOwners,
  localToday,
  listEntries,
  entriesSince,
  deleteEntry,
  listFinance,
  addFinance,
  deleteFinance,
  FINANCE_CATEGORIES,
  listHealth,
  addHealth,
  deleteHealth,
  listGoals,
  applyGoal,
  deleteGoal,
  setGoalCurrent,
  goalLog,
  deleteGoalLog,
  updateGoalLog,
  logMetric,
  upsertMetric,
  listMetricsWithStats,
  metricHistory,
  setMetricDay,
  updateMetricMeta,
  deleteMetric,
  deleteMetricLog,
  listConversations,
  deleteConversation,
  listConditions,
  getCondition,
  closeCondition,
  deleteCondition,
  healthBetween,
  listMeals,
  deleteMeal,
  listHabits,
  addHabit,
  logHabit,
  unlogHabit,
  deleteHabit,
  addTask,
  listTasks,
  completeTask,
  reopenTask,
  deleteTask,
  aiUsageSummary,
  userUsageCost,
  userUsageDetails,
  listProfileFacts,
  upsertProfileFact,
  deleteProfileFact,
  getAdminByUsername,
  getAdminById,
  countAdmins,
  createAdmin,
  touchAdminLogin,
  listUsersWithStats,
  platformStats,
  savePushSubscription,
  deletePushSubscription,
  listNotifications,
  unreadNotificationCount,
  markNotificationsRead,
  addIdea,
  listIdeas,
  setIdeaStatus,
  deleteIdea,
  addThought,
  listThoughts,
  deleteThought,
  addProblem,
  listProblems,
  setProblemStatus,
  deleteProblem,
  entriesBetween,
  addFile,
  listFiles,
  getFile,
  deleteFile,
  updateFinance,
  getFinance,
  markFinanceDirty,
  updateHealth,
  updateEntry,
  updateTaskFields,
  updateMeal,
  updateGoalMeta,
  updateIdeaFields,
  updateProblemFields,
  updateHabitFields,
  getFinanceBudget,
  setFinanceBudget,
  addRecurring,
  listRecurring,
  deleteRecurring,
  addAskMessage,
  listAskMessages,
  clearAskMessages,
  recentIdenticalConversation,
  addAsset,
  listAssets,
  listAssetLog,
  updateAsset,
  deleteAsset,
  getAssetMarket,
  setAssetMarket,
  getSetting,
  setSetting,
} from "./db.js";
import { pushEnabled, vapidPublicKey, sendPushToUser, notifyUser } from "./push.js";
import { analyzeEntries, doctorReport, unifiedReport, transcribe, PRICING, chatAboutJournal, classifyImage, textToSpeech, PROVIDERS, aiSettings, saveAiSettings, aiConfigured, aiErrorMessage, refreshAi, chatModel } from "./openai.js";
import OpenAI from "openai";
import { versionStatus, pullUpdate, scheduleRestart } from "./updater.js";
import { buildReportData } from "./report.js";
import { runAgent } from "./agent.js";
import { syncFinance, forgetFinance } from "./machine.js";
import { setFinanceProject, markFinanceSynced } from "./db.js";
import { workOn } from "./work.js";
import * as Q from "./quran.js";
import * as WP from "./workpage.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const publicDir = join(__dirname, "..", "public");
const uploadsDir = join(__dirname, "..", "data", "uploads"); // ملفات المستخدمين المرفوعة

// نحفظ الصوت الخام فور وصوله — لو التفريغ فشل ميضيعش (نقدر نسترجعه من data/uploads/<user>/voice)
function persistAudio(userId, prefix, ext, buf) {
  try {
    const dir = join(uploadsDir, String(userId), "voice");
    mkdirSync(dir, { recursive: true });
    const p = join(dir, `${prefix}-${Date.now()}.${ext}`);
    writeFileSync(p, buf);
    return p;
  } catch (e) { console.error("persistAudio error:", e); return null; }
}
function cleanupAudio(p) { if (p) { try { unlinkSync(p); } catch {} } }

/* ===================== الجلسات ===================== */

const SESSION_TTL = 30 * 86400 * 1000;
const sessions = new Map(); // token -> { userId, pw, expiresAt }

// وضع «حساب واحد»: لو SINGLE_USER_ID متحدد، الحساب ده بس هو اللي يدخل — أي حساب تاني
// (ولوحة الأدمن كلها) مقفول، حتى لو كلمة السر صح.
// حسابات «محفظة قرآن» مسموحلها تدخل حتى في وضع الحساب الواحد — بس على صفحة /quran لوحدها.
const userAllowed = (userId) => !config.singleUserId || userId === config.singleUserId || Q.isQuran(userId);

function newSession(user) {
  const token = crypto.randomBytes(24).toString("hex");
  sessions.set(token, { userId: user.id, pw: user.password_hash, expiresAt: Date.now() + SESSION_TTL });
  return token;
}

function sessionUser(req) {
  const token = parseCookies(req).dawenli_session;
  if (!token) return null;
  const s = sessions.get(token);
  if (!s) return null;
  if (Date.now() > s.expiresAt) {
    sessions.delete(token);
    return null;
  }
  const user = getUserById(s.userId);
  // تغيير كلمة السر بيطرد كل الأجهزة المفتوحة فورًا
  if (!user || !userAllowed(user.id) || user.password_hash !== s.pw) {
    sessions.delete(token);
    return null;
  }
  return user;
}

const safeDecode = (v) => { try { return decodeURIComponent(v); } catch { return ""; } };
function parseCookies(req) {
  const h = req.headers.cookie || "";
  return Object.fromEntries(
    h
      .split(";")
      .map((c) => c.trim().split("="))
      .filter((p) => p[0])
      .map(([k, ...v]) => [k, safeDecode(v.join("="))])
  );
}

/* ===================== جلسات الأدمن (منفصلة تمامًا عن المستخدمين) ===================== */

const adminSessions = new Map(); // token -> { adminId, expiresAt }

function newAdminSession(adminId) {
  const token = crypto.randomBytes(24).toString("hex");
  adminSessions.set(token, { adminId, expiresAt: Date.now() + SESSION_TTL });
  return token;
}
function sessionAdmin(req) {
  if (config.singleUserId) return null; // اللوحة بتعرض بيانات المستخدمين — مقفولة في وضع الحساب الواحد
  const token = parseCookies(req).dawenli_admin;
  if (!token) return null;
  const s = adminSessions.get(token);
  if (!s) return null;
  if (Date.now() > s.expiresAt) {
    adminSessions.delete(token);
    return null;
  }
  return getAdminById(s.adminId);
}

/* ===================== كلمات السر (scrypt — من غير مكتبات) ===================== */

function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(String(pw), salt, 64).toString("hex");
  return `${salt}:${hash}`;
}
function verifyPassword(pw, stored) {
  try {
    const [salt, hash] = String(stored).split(":");
    return crypto.timingSafeEqual(
      Buffer.from(hash, "hex"),
      crypto.scryptSync(String(pw), salt, 64)
    );
  } catch {
    return false;
  }
}

// وصف بسيط للجهاز في إشعار الدخول
function deviceName(req) {
  const ua = String(req.headers["user-agent"] || "");
  const os = /iPhone|iPad/.test(ua) ? "آيفون" : /Android/.test(ua) ? "أندرويد" : /Windows/.test(ua) ? "ويندوز" : /Macintosh/.test(ua) ? "ماك" : /Linux/.test(ua) ? "لينكس" : "جهاز غير معروف";
  return os;
}

/* ===================== السيرفر ===================== */

/* ===================== Rate limiting (in-memory, per-IP) ===================== */
// نافذة ثابتة بسيطة — تكفي لمنع تخمين كلمات السر من غير مكتبات.
const rlBuckets = new Map(); // key -> { count, resetAt }
function rateLimit({ bucket, max, windowMs }) {
  return (req, res, next) => {
    // req.ip (مع trust proxy) مش أول قيمة في X-Forwarded-For — دي العميل يقدر يزوّرها ويعدّي الحد
    const ip = req.ip || req.socket.remoteAddress || "?";
    const key = `${bucket}:${ip}`;
    const nowMs = Date.now();
    let entry = rlBuckets.get(key);
    if (!entry || nowMs > entry.resetAt) {
      entry = { count: 0, resetAt: nowMs + windowMs };
      rlBuckets.set(key, entry);
    }
    entry.count++;
    if (entry.count > max) {
      const sec = Math.ceil((entry.resetAt - nowMs) / 1000);
      res.setHeader("Retry-After", String(sec));
      return res.status(429).json({ error: `محاولات كتير — استنى ${sec} ثانية وجرّب تاني` });
    }
    next();
  };
}
// تنظيف دوري للذاكرة
setInterval(() => {
  const t = Date.now();
  for (const [k, v] of rlBuckets) if (t > v.resetAt) rlBuckets.delete(k);
}, 10 * 60 * 1000).unref?.();

const loginLimiter = rateLimit({ bucket: "login", max: 8, windowMs: 10 * 60 * 1000 }); // 8 / 10د
const voiceLimiter = rateLimit({ bucket: "voice", max: 40, windowMs: 10 * 60 * 1000 });
const uploadLimiter = rateLimit({ bucket: "upload", max: 30, windowMs: 10 * 60 * 1000 });
const reportLimiter = rateLimit({ bucket: "report", max: 5, windowMs: 15 * 60 * 1000 }); // بلاغات: ٥ كل ربع ساعة
// أنواع مسموح برفعها — صور نقطية + PDF بس. **مرفوض SVG** (ممكن يحمل سكربت = XSS).
const ALLOWED_UPLOAD = new Set([
  "image/png", "image/jpeg", "image/jpg", "image/webp", "image/gif", "image/heic", "image/heif", "application/pdf",
]);

// باني سياق "اسأل دوّنلي" حسب النطاق المختار — مستخدم في الشات النصي والصوتي.
function buildAskContext(userId, scope, date, from, to) {
  const journalCtx = (rows) =>
    rows.map((e) => `📅 ${e.entry_date}${e.mood ? ` (${e.mood})` : ""}: ${e.transcript || e.summary || ""}`).join("\n\n");
  switch (scope) {
    case "day": return journalCtx(entriesBetween(userId, date, date));
    case "range": return journalCtx(entriesBetween(userId, from, to));
    case "finance":
      return listFinance(userId, 500).map((f) => `📅 ${f.entry_date} ${f.direction === "income" ? "دخل" : "صرف"} ${f.amount} ${f.currency || "جنيه"}${f.category ? " · " + f.category : ""}${f.note ? " · " + f.note : ""}`).join("\n");
    case "health":
      return listHealth(userId, 500).map((h) => `📅 ${h.entry_date} [${h.category}] ${h.detail}${h.body_region && h.body_region !== "عام" ? " (" + h.body_region + ")" : ""}`).join("\n");
    case "mental":
      return listHealth(userId, 500).filter((h) => h.category === "نفسية").map((h) => `📅 ${h.entry_date}: ${h.detail}`).join("\n");
    case "goals":
      return listGoals(userId).map((g) => `🎯 ${g.title}: ${g.current}${g.target ? " / " + g.target : ""}${g.unit ? " " + g.unit : ""}`).join("\n");
    case "habits":
      return listHabits(userId).map((h) => `🔁 ${h.title} (${h.kind === "quit" ? "بيبطّلها" : "بيعملها"}) — ستريك ${h.streak}، اتعملت ${h.total} مرة`).join("\n");
    case "tasks":
      return listTasks(userId, "0000-01-01", "9999-12-31").map((t) => `📌 ${t.due_date}${t.due_time ? " " + t.due_time : ""} — ${t.title} [${t.status === "done" ? "اتعملت" : "لسه"}]`).join("\n");
    case "meals":
      return listMeals(userId, 500).map((m) => `🍽️ ${m.entry_date}${m.at_time ? " " + m.at_time : ""}: ${m.items}${m.note ? " · " + m.note : ""}`).join("\n");
    case "ideas":
      return listIdeas(userId).map((i) => `💡 ${i.title}${i.detail ? " — " + i.detail : ""} [${i.status}]`).join("\n");
    case "problems":
      return listProblems(userId).map((p) => `🧩 ${p.title}${p.detail ? " — " + p.detail : ""} [${p.area || "-"}/${p.status}]`).join("\n");
    default:
      return journalCtx(listEntries(userId, 500));
  }
}

export function startServer() {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", "loopback"); // نصدّق nginx اللي على نفس السيرفر بس

  // هيدرات أمان أساسية على كل الردود
  app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "SAMEORIGIN");
    res.setHeader("Referrer-Policy", "same-origin");
    res.setHeader("Permissions-Policy", "microphone=(self), camera=()");
    if (req.secure) res.setHeader("Strict-Transport-Security", "max-age=31536000");
    if (req.path.startsWith("/api/")) res.setHeader("Cache-Control", "no-store");
    next();
  });

  // CORS للـ API — عشان تطبيق الموبايل (Capacitor/أصول native) يقدر ينادي الـ APIs بالكوكيز.
  // أصول معروفة بس (allowlist) — آمن. الويب نفسه same-origin فمش محتاج ده.
  const APP_ORIGINS = new Set([
    "capacitor://localhost", "ionic://localhost",
    "http://localhost", "https://localhost",
    "https://dawenli.com", "https://www.dawenli.com",
  ]);
  app.use("/api", (req, res, next) => {
    const origin = req.headers.origin;
    if (origin && APP_ORIGINS.has(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Credentials", "true");
      res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,DELETE,OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type");
      if (req.method === "OPTIONS") return res.sendStatus(204);
    }
    next();
  });

  // JSON صغيرة للـ API العادي؛ الصوت ليه parser منفصل (raw) في endpoint بتاعه
  app.use(express.json({ limit: "64kb" }));

  // 📖 حساب محفظة القرآن: مسموحله صفحة /quran والـ API بتاعها بس. أي حاجة تانية في دوّنلي مقفولة عليه.
  const QURAN_OK = /^\/(quran(\.html)?$|api\/q\/|api\/logout$|login|style\.css$|assets\/|manifest\.webmanifest$|sw\.js$)/;
  app.use((req, res, next) => {
    const u = sessionUser(req);
    if (!u || !Q.isQuran(u.id) || QURAN_OK.test(req.path)) return next();
    if (req.path.startsWith("/api/")) return res.status(403).json({ ok: false, error: "مش مسموح" });
    return res.redirect("/quran");
  });

  const secureFlag = (req) => (req.secure ? "; Secure" : "");
  const DUMMY_HASH = hashPassword(crypto.randomBytes(16).toString("hex"));

  function openSession(req, res, user, remember) {
    const token = newSession(user);
    const maxAge = remember === false ? "" : `; Max-Age=${30 * 86400}`;
    res.setHeader(
      "Set-Cookie",
      `dawenli_session=${token}; HttpOnly; SameSite=Strict; Path=/${maxAge}${secureFlag(req)}`
    );
  }

  // bootstrap: أول أدمن من DASHBOARD_PASSWORD (يوزر: admin) لو مفيش أدمنز
  if (countAdmins() === 0 && config.dashboardPassword) {
    createAdmin({ username: "admin", passwordHash: hashPassword(config.dashboardPassword) });
    console.log("👤 اتعمل أدمن افتراضي: admin (الباسورد = DASHBOARD_PASSWORD) — غيّره بعد أول دخول");
  }

  function openAdminSession(req, res, adminId, remember) {
    const token = newAdminSession(adminId);
    const maxAge = remember === false ? "" : `; Max-Age=${30 * 86400}`;
    res.setHeader("Set-Cookie", `dawenli_admin=${token}; HttpOnly; SameSite=Strict; Path=/${maxAge}${secureFlag(req)}`);
  }

  // دخول المستخدمين: إيميل + باسورد (مفيش أدمن هنا)
  app.post("/api/login", loginLimiter, (req, res) => {
    const { email, password, remember } = req.body || {};
    const user = email && password ? getUserByEmail(email) : null;
    // بنحسب الـ hash في كل الحالات عشان وقت الرد مايكشفش الإيميل موجود ولا لأ
    const pwOk = verifyPassword(password || "", user?.password_hash || DUMMY_HASH);
    if (!user?.password_hash || !pwOk || !userAllowed(user.id)) {
      console.warn(`🔒 محاولة دخول فاشلة من ${req.ip}`);
      return res.status(401).json({ ok: false, error: "بيانات الدخول غلط" });
    }
    // كلمة سر اتوقفت (اتكشفت مثلًا) — لازم تتغيّر من السيرفر بـ scripts/reset-password.js
    if (getSetting(`pw_blocked:${user.id}`))
      return res.status(403).json({ ok: false, error: "كلمة السر دي اتوقفت لأسباب أمان — لازم تتغيّر من السيرفر الأول" });
    openSession(req, res, user, remember);
    notifyUser(user.id, {
      title: "🔐 دخول جديد على حسابك",
      body: `${deviceName(req)} — ${req.ip}. لو مش انت، غيّر كلمة السر فورًا.`,
      url: "/",
      icon: "🔐",
    }).catch(() => {});
    return res.json({ ok: true });
  });

  /* ===== رابط دخول لمرة واحدة (بيتعمل من السيرفر بس: scripts/login-link.js) ===== */
  function loginLinkUser(token) {
    let link;
    try { link = JSON.parse(getSetting("login_link") || "null"); } catch { return null; }
    if (!link || !(Date.now() < link.expiresAt)) return null;
    const hash = crypto.createHash("sha256").update(String(token)).digest();
    const stored = Buffer.from(String(link.hash), "hex");
    if (stored.length !== hash.length || !crypto.timingSafeEqual(stored, hash)) return null;
    const user = getUserById(link.userId);
    return user && userAllowed(user.id) ? user : null;
  }
  const loginLinkPage = (body) => `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>دوّنلي — دخول</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;font-family:system-ui,Tahoma,sans-serif;background:#f5f5f7;color:#1d1d1f}
main{background:#fff;border-radius:20px;padding:36px 28px;width:min(340px,86vw);text-align:center;box-shadow:0 10px 40px #0001}
h1{font-size:22px;margin:0 0 10px}p{color:#6e6e73;line-height:1.7;margin:0 0 22px}
button,a{display:block;width:100%;box-sizing:border-box;padding:14px;border:0;border-radius:12px;background:#4f46e5;color:#fff;font:600 17px inherit;font-family:inherit;text-decoration:none;cursor:pointer}</style>
</head><body><main>${body}</main></body></html>`;
  const loginLinkDead = (res) =>
    res.status(410).send(loginLinkPage(`<h1>الرابط ده مش شغّال</h1><p>يا إمّا اتستعمل قبل كده أو وقته خلص.</p><a href="/login">صفحة الدخول</a>`));

  // GET بيعرض زرار بس ومابيستهلكش الرابط — عشان معاينة الروابط في الشات ماتحرقوش
  app.get("/login-link/:token", loginLimiter, (req, res) => {
    res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
    if (!loginLinkUser(req.params.token)) return loginLinkDead(res);
    res.send(loginLinkPage(`<h1>أهلًا بيك في دوّنلي</h1><p>الرابط ده بيشتغل مرة واحدة بس.</p><form method="post"><button>ادخل على حسابي</button></form>`));
  });
  app.post("/login-link/:token", loginLimiter, (req, res) => {
    res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
    const user = loginLinkUser(req.params.token);
    if (!user) return loginLinkDead(res);
    setSetting("login_link", null); // اتستعمل خلاص
    openSession(req, res, user, true);
    notifyUser(user.id, {
      title: "🔐 دخول جديد على حسابك",
      body: `برابط دخول — ${deviceName(req)} — ${req.ip}. لو مش انت، غيّر كلمة السر فورًا.`,
      url: "/",
      icon: "🔐",
    }).catch(() => {});
    res.redirect(303, "/");
  });

  /* ===== دخول الأدمن (منفصل) ===== */
  app.post("/api/admin/login", loginLimiter, (req, res) => {
    if (config.singleUserId) return res.status(404).json({ ok: false, error: "مش موجود" });
    const { username, password, remember } = req.body || {};
    const admin = getAdminByUsername(username);
    if (!admin || !verifyPassword(password || "", admin.password_hash)) {
      return res.status(401).json({ ok: false, error: "اسم المستخدم أو كلمة السر غلط" });
    }
    touchAdminLogin(admin.id);
    openAdminSession(req, res, admin.id, remember);
    return res.json({ ok: true });
  });
  app.post("/api/admin/logout", (req, res) => {
    adminSessions.delete(parseCookies(req).dawenli_admin);
    res.setHeader("Set-Cookie", "dawenli_admin=; HttpOnly; Path=/; Max-Age=0");
    res.json({ ok: true });
  });

  // حساب جديد بالإيميل
  // التسجيل العام مقفول — الحسابات بتتعمل من لوحة الأدمن بس
  app.post("/api/signup", loginLimiter, (_req, res) => {
    return res.status(403).json({ ok: false, error: "التسجيل مقفول — تواصل مع الأدمن عشان يفتحلك حساب" });
  });

  app.post("/api/logout", (req, res) => {
    sessions.delete(parseCookies(req).dawenli_session);
    res.setHeader("Set-Cookie", "dawenli_session=; HttpOnly; Path=/; Max-Age=0");
    res.json({ ok: true });
  });

  // أصول عامة (مفيهاش بيانات حسّاسة)
  app.get("/style.css", (_req, res) => res.sendFile(join(publicDir, "style.css")));
  app.get("/login.js", (_req, res) => res.sendFile(join(publicDir, "login.js")));
  app.use("/assets", express.static(join(publicDir, "assets")));

  // PWA — الـ manifest و الـ service worker لازم يتقدّموا من الجذر (scope = "/")
  app.get("/manifest.webmanifest", (_req, res) => {
    res.type("application/manifest+json");
    res.sendFile(join(publicDir, "manifest.webmanifest"));
  });
  app.get("/sw.js", (_req, res) => {
    res.set("Cache-Control", "no-cache");
    res.type("application/javascript");
    res.sendFile(join(publicDir, "sw.js"));
  });

  app.get(["/login", "/login.html"], (req, res) => {
    if (sessionUser(req)) return res.redirect("/");
    res.sendFile(join(publicDir, "login.html"));
  });

  app.get(["/landing", "/landing.html", "/welcome"], (req, res) => {
    // اللي مسجّل دخول مايشوفش صفحة الهبوط — يروح الداشبورد على طول
    if (sessionUser(req)) return res.redirect("/");
    res.sendFile(join(publicDir, "landing.html"));
  });

  // محمي: السكربت والصفحة والبيانات
  app.get("/app.js", (req, res) =>
    sessionUser(req) ? res.sendFile(join(publicDir, "app.js")) : res.status(401).end()
  );
  // 💼 المشاريع / 💸 ماليات المحتوى — صفحات الماكينة زي ما هي، لصاحب الشغل بس
  const workPage = (file) => (req, res) => {
    const u = sessionUser(req);
    if (!u) return res.redirect("/login");
    if (!workOn(u.id)) return res.redirect("/");
    res.set("Cache-Control", "no-cache");
    res.sendFile(join(publicDir, file));
  };
  app.get(["/projects", "/projects.html"], workPage("projects.html"));
  app.get(["/content", "/content-money.html"], workPage("content-money.html"));
  app.get(["/w-mobile.css", "/w-dawenli.css", "/w-embed.js"], (req, res) => {
    res.set("Cache-Control", "no-cache");
    res.sendFile(join(publicDir, req.path.slice(1)));
  });
  // لوجوهات المشاريع (اتنقلت من uploads بتاعة الماكينة)
  app.get("/uploads/:file", (req, res) => {
    const u = sessionUser(req);
    if (!u || !workOn(u.id)) return res.status(404).end();
    const f = String(req.params.file || "");
    if (!/^[\w.-]+$/.test(f)) return res.status(400).end();
    res.sendFile(join(process.cwd(), "data", "work-uploads", f), (err) => err && res.status(404).end());
  });

  /* ===== 📖 محفظة قرآن ===== */
  const qRun = (fn) => (req, res) => {
    const u = sessionUser(req);
    if (!u || !Q.isQuran(u.id)) return res.status(401).json({ ok: false });
    try { res.json(fn(u.id, req, u) ?? { ok: true }); }
    catch (e) { res.status(400).json({ ok: false, error: e.message || "حصلت مشكلة" }); }
  };
  app.get(["/quran", "/quran.html"], (req, res) => {
    const u = sessionUser(req);
    if (!u) return res.redirect("/login");
    if (!Q.isQuran(u.id)) return res.redirect("/");
    res.set("Cache-Control", "no-cache");
    res.sendFile(join(publicDir, "quran.html"));
  });
  app.get("/api/q/data", qRun((o, _r, u) => ({ name: u.name || "", students: Q.listStudents(o), summary: Q.summary(o) })));
  app.get("/api/q/payments", qRun((o, req) => ({ payments: Q.listPayments(o, req.query.student) })));
  app.post("/api/q/student", qRun((o, req) => ({ ok: true, id: Q.saveStudent(o, req.body || {}) })));
  app.delete("/api/q/student", qRun((o, req) => { Q.deleteStudent(o, req.query.id); }));
  app.post("/api/q/payment", qRun((o, req) => ({ ok: true, id: Q.addPayment(o, req.body || {}) })));
  app.delete("/api/q/payment", qRun((o, req) => { Q.deletePayment(o, req.query.id); }));

  app.get("/", (req, res) => {
    // الزائر الجديد يشوف صفحة الهبوط (وفيها «نزّل التطبيق») أول حاجة؛ المسجّل يدخل الداشبورد.
    if (!sessionUser(req)) return res.redirect("/landing");
    res.sendFile(join(publicDir, "index.html"));
  });

  /* ===== صفحات الأدمن ===== */
  app.get(["/admin/login", "/admin-login.html"], (req, res) => {
    if (config.singleUserId) return res.redirect("/login");
    if (sessionAdmin(req)) return res.redirect("/admin");
    res.sendFile(join(publicDir, "admin-login.html"));
  });
  app.get("/admin.js", (req, res) =>
    sessionAdmin(req) ? res.sendFile(join(publicDir, "admin.js")) : res.status(401).end()
  );
  app.get(["/admin", "/admin.html"], (req, res) => {
    if (!sessionAdmin(req)) return res.redirect("/admin/login");
    res.sendFile(join(publicDir, "admin.html"));
  });

  // gate: بيرجّع المستخدم بتاع الجلسة أو بيقفل الطلب
  const gate = (req, res) => {
    const user = sessionUser(req);
    if (!user) {
      res.status(401).json({ error: "غير مصرّح" });
      return null;
    }
    return user;
  };

  // adminGate: للـ endpoints الخاصة بلوحة الأدمن
  const adminGate = (req, res) => {
    const admin = sessionAdmin(req);
    if (!admin) {
      res.status(401).json({ error: "غير مصرّح" });
      return null;
    }
    return admin;
  };
  // ownerGate: الأدمن أو صاحب التطبيق (is_owner) — عشان صاحب التطبيق يظبّط مزود
  // الذكاء والتحديثات من جوّه التطبيق من غير ما يسجّل دخول تاني في لوحة الأدمن.
  // المستخدمين العاديين مايوصلوش (دي إعدادات بتأثر على التطبيق كله).
  const ownerGate = (req, res) => {
    if (sessionAdmin(req)) return { kind: "admin" };
    const user = sessionUser(req);
    if (user?.is_owner) return { kind: "owner", user };
    res.status(403).json({ error: "الإعدادات دي لصاحب التطبيق بس" });
    return null;
  };

  /* ===== API الأدمن ===== */
  app.get("/api/admin/me", (req, res) => {
    const admin = adminGate(req, res);
    if (!admin) return;
    res.json({ username: admin.username, lastLogin: admin.last_login });
  });
  app.get("/api/admin/overview", (req, res) => {
    const admin = adminGate(req, res);
    if (!admin) return;
    res.json({
      stats: platformStats(),
      users: listUsersWithStats(),
      usage: aiUsageSummary(30),
      pricing: PRICING,
    });
  });
  /* ===== تحديثات التطبيق من الجيت ===== */
  app.get("/api/admin/version", async (req, res) => {
    if (!ownerGate(req, res)) return;
    // check=0 → قراءة سريعة من غير ما نضرب على الريبو (للعرض الأولي)
    res.json(await versionStatus({ checkRemote: req.query.check !== "0" }));
  });
  let _updating = false;
  app.post("/api/admin/update", async (req, res) => {
    if (!ownerGate(req, res)) return;
    if (_updating) return res.status(409).json({ ok: false, error: "فيه تحديث شغّال دلوقتي — استنى شوية" });
    _updating = true;
    try {
      const out = await pullUpdate();
      if (out.ok && out.changed) {
        res.json({ ...out, restarting: true, message: "التحديث نزل ✅ — التطبيق بيقوم تاني، استنى ثواني واعمل ريفريش" });
        scheduleRestart(); // بعد ما الرد يوصل
        return;
      }
      res.status(out.ok ? 200 : 500).json(out);
    } catch (e) {
      res.status(500).json({ ok: false, error: String(e?.message || e).slice(0, 200) });
    } finally {
      _updating = false;
    }
  });

  /* ===== إعدادات مزود الذكاء (OpenAI / Gemini / Grok / مخصص) ===== */
  app.get("/api/admin/ai-settings", (req, res) => {
    if (!ownerGate(req, res)) return;
    const s = aiSettings();
    res.json({
      configured: !!s.apiKey,
      source: s.source, // db = من الإعدادات، env = من ملف .env القديم، none = محتاج إعداد
      provider: s.provider,
      model: s.model,
      baseUrl: s.provider === "custom" ? s.baseURL : undefined,
      // المفتاح مايتبعتش كامل أبدًا — آخر ٤ حروف للتأكيد بس
      keyHint: s.apiKey ? `…${s.apiKey.slice(-4)}` : null,
      hasVoiceKey: !!s.voiceKey,
      providers: Object.fromEntries(
        Object.entries(PROVIDERS).map(([k, p]) => [k, { label: p.label, defaultModel: p.defaultModel }])
      ),
    });
  });
  app.put("/api/admin/ai-settings", (req, res) => {
    if (!ownerGate(req, res)) return;
    const { provider, api_key, model, base_url, voice_key } = req.body || {};
    if (!PROVIDERS[provider]) return res.status(400).json({ error: "اختار مزود صحيح" });
    const existing = aiSettings();
    if (!api_key && existing.source !== "db") return res.status(400).json({ error: "حط مفتاح الـ API" });
    if (provider === "custom" && !String(base_url || "").startsWith("http"))
      return res.status(400).json({ error: "المزود المخصص محتاج baseURL صحيح (يبدأ بـ https)" });
    saveAiSettings({
      provider,
      apiKey: api_key || undefined,
      model: model || PROVIDERS[provider].defaultModel,
      baseUrl: provider === "custom" ? base_url : undefined,
      voiceKey: voice_key !== undefined ? voice_key : undefined,
    });
    res.json({ ok: true });
  });
  // اختبار حي: بيكلم المزود فعلاً بمفتاح/موديل الفورم (من غير حفظ) أو بالمحفوظ لو الفورم فاضي
  app.post("/api/admin/ai-settings/test", async (req, res) => {
    if (!ownerGate(req, res)) return;
    const { provider, api_key, model, base_url } = req.body || {};
    const saved = aiSettings();
    const p = PROVIDERS[provider || saved.provider] || PROVIDERS.openai;
    const key = api_key || saved.apiKey;
    const baseURL = (provider || saved.provider) === "custom" ? (base_url || saved.baseURL) : p.baseURL;
    const testModel = model || (provider && provider !== saved.provider ? p.defaultModel : saved.model) || p.defaultModel;
    if (!key) return res.status(400).json({ error: "مفيش مفتاح للاختبار" });
    try {
      const tc = new OpenAI({ apiKey: key, ...(baseURL ? { baseURL } : {}), timeout: 20000, maxRetries: 0 });
      const r = await tc.chat.completions.create({
        model: testModel,
        messages: [{ role: "user", content: "رد بكلمة واحدة بس: تمام" }],
        max_tokens: 10,
      });
      res.json({ ok: true, model: testModel, reply: (r.choices?.[0]?.message?.content || "").trim() });
    } catch (err) {
      const friendly = aiErrorMessage(err);
      res.json({ ok: false, model: testModel, error: friendly || String(err?.message || err).slice(0, 300) });
    }
  });

  // إنشاء حساب مستخدم من الأدمن (التسجيل العام مقفول)
  app.post("/api/admin/users", (req, res) => {
    const admin = adminGate(req, res);
    if (!admin) return;
    const { name, email, password } = req.body || {};
    const cleanEmail = String(email || "").trim().toLowerCase();
    if (!/^\S+@\S+\.\S+$/.test(cleanEmail)) return res.status(400).json({ error: "اكتب إيميل صحيح" });
    if (!password || String(password).length < 12) return res.status(400).json({ error: "كلمة السر لازم ١٢ حرف على الأقل" });
    const user = createEmailUser({
      name: String(name || "").trim() || null,
      email: cleanEmail,
      passwordHash: hashPassword(password),
    });
    if (!user) return res.status(409).json({ error: "الإيميل ده متسجّل قبل كده" });
    res.json({ ok: true, user: { id: user.id, email: cleanEmail, name: user.name } });
  });
  // تحويل ملكية التطبيق لحساب (المالك بيقدر يظبّط الذكاء والتحديثات من جوّه التطبيق)
  app.put("/api/admin/users/:id/owner", (req, res) => {
    const admin = adminGate(req, res);
    if (!admin) return;
    const id = Number(req.params.id);
    const target = getUserById(id);
    if (!target) return res.status(404).json({ error: "الحساب مش موجود" });
    const makeOwner = !!(req.body || {}).is_owner;
    if (makeOwner && !target.email) return res.status(400).json({ error: "الحساب ده مالوش إيميل فمينفعش يسجّل دخول" });
    if (!makeOwner && countLoginableOwners() <= 1 && target.is_owner)
      return res.status(400).json({ error: "ده آخر صاحب للتطبيق — عيّن واحد تاني الأول" });
    res.json({ ok: setUserOwner(id, makeOwner) });
  });
  // تفاصيل مستخدم واحد (قراءة فقط للمراقبة)
  app.get("/api/admin/users/:id", (req, res) => {
    const admin = adminGate(req, res);
    if (!admin) return;
    const uid = Number(req.params.id);
    const u = getUserById(uid);
    if (!u) return res.status(404).json({ error: "المستخدم مش موجود" });
    res.json({
      user: { id: u.id, name: u.name, email: u.email, last_seen: u.last_seen, created_at: u.created_at, is_owner: !!u.is_owner },
      entries: listEntries(uid, 30),
      finance: listFinance(uid, 50),
      health: listHealth(uid, 50),
      goals: listGoals(uid),
      habits: listHabits(uid),
      tasks: listTasks(uid, "0000-01-01", "9999-12-31"),
      profile: listProfileFacts(uid),
    });
  });

  app.get("/api/me", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    res.json({
      id: user.id,
      name: user.name,
      isOwner: !!user.is_owner,
      work: workOn(user.id), // تاب «💼 الشغل» لصاحبه بس
      today: localToday(),
    });
  });
  // تكلفة المستخدم على الذكاء الاصطناعي — يظهر له في الرئيسية
  app.get("/api/my-usage", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    res.json(userUsageCost(user.id));
  });
  // تفاصيل تكلفة الـ AI للمستخدم نفسه (مقسّمة بالنوع)
  app.get("/api/my-usage/details", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    res.json({ ...userUsageDetails(user.id), pricing: PRICING, usdEgp: getAssetMarket()?.rates?.USD || null });
  });

  /* ===== إشعارات PWA (Web Push) ===== */
  // مفتاح VAPID العام — العميل بيستخدمه عشان يعمل subscribe
  app.get("/api/push/key", (req, res) => {
    if (!gate(req, res)) return;
    res.json({ enabled: pushEnabled, key: pushEnabled ? vapidPublicKey : null });
  });
  // تسجيل اشتراك جهاز
  app.post("/api/push/subscribe", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    if (!pushEnabled) return res.status(503).json({ error: "push_disabled" });
    const ok = savePushSubscription(user.id, req.body);
    if (!ok) return res.status(400).json({ error: "bad_subscription" });
    res.json({ ok: true });
  });
  // إلغاء اشتراك جهاز
  app.post("/api/push/unsubscribe", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    deletePushSubscription(req.body?.endpoint);
    res.json({ ok: true });
  });
  // إشعار تجريبي للمستخدم الحالي (بيتخزّن في الجرس كمان)
  app.post("/api/push/test", async (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    const sent = await notifyUser(user.id, {
      title: "دوّنلي ✍️",
      body: "التنبيهات شغّالة! هفكّرك تدوّن يومك كل يوم.",
      url: "/",
      icon: "🔔",
    });
    res.json({ ok: true, sent });
  });

  /* ===== إشعارات داخل التطبيق (الجرس) ===== */
  app.get("/api/notifications", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    res.json({
      items: listNotifications(user.id, 30),
      unread: unreadNotificationCount(user.id),
    });
  });
  app.post("/api/notifications/read", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    markNotificationsRead(user.id, req.body?.id || null);
    res.json({ ok: true, unread: unreadNotificationCount(user.id) });
  });

  /* ===== الأقسام ===== */
  app.get("/api/entries", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    res.json(listEntries(user.id, 500));
  });
  app.get("/api/finance", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    res.json(listFinance(user.id, 100000)); // كل العمليات — الإجماليات بتتحسب منها في الواجهة
  });
  app.get("/api/health", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    res.json(listHealth(user.id, 500));
  });
  app.get("/api/goals", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    res.json(listGoals(user.id));
  });
  app.get("/api/conversations", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    res.json(listConversations(user.id, 500));
  });
  app.get("/api/conditions", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    res.json(listConditions(user.id));
  });
  app.get("/api/meals", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    res.json(listMeals(user.id, 500));
  });
  app.get("/api/habits", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    res.json(listHabits(user.id));
  });

  /* ===== الذاكرة الدائمة (دوّنلي يعرف عنك) ===== */
  app.get("/api/profile", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    res.json(listProfileFacts(user.id));
  });
  app.post("/api/profile", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    const { category, key, value } = req.body || {};
    if (!key || !value) return res.status(400).json({ error: "المفتاح والقيمة مطلوبين" });
    res.json({ ok: true, fact: upsertProfileFact({ userId: user.id, category, key, value }) });
  });
  app.delete("/api/profile/:id", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    res.json({ ok: deleteProfileFact(user.id, Number(req.params.id)) });
  });

  /* ===== المهام والتقويم ===== */
  app.get("/api/tasks", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    const from = String(req.query.from || "0000-01-01");
    const to = String(req.query.to || "9999-12-31");
    res.json(listTasks(user.id, from, to));
  });
  app.post("/api/tasks", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    const { title, dueDate, dueTime, note, resources } = req.body || {};
    if (!title) return res.status(400).json({ error: "العنوان مطلوب" });
    // dueDate = "" → مهمة عامة من غير يوم (مسموح)
    res.json({ ok: true, task: addTask({ userId: user.id, title, dueDate, dueTime, note, resources }) });
  });
  app.put("/api/tasks/:id/done", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    res.json({ ok: !!completeTask(user.id, { id: Number(req.params.id) }) });
  });
  app.put("/api/tasks/:id/reopen", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    res.json({ ok: reopenTask(user.id, Number(req.params.id)) });
  });
  app.delete("/api/tasks/:id", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    res.json({ ok: deleteTask(user.id, Number(req.params.id)) });
  });

  /* ===== الأفكار (دماغك) ===== */
  app.get("/api/ideas", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    res.json(listIdeas(user.id));
  });
  app.post("/api/ideas", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    const { title, detail } = req.body || {};
    if (!title) return res.status(400).json({ error: "اكتب الفكرة" });
    res.json({ ok: true, idea: addIdea({ userId: user.id, title, detail }) });
  });
  app.put("/api/ideas/:id/status", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    res.json({ ok: setIdeaStatus(user.id, Number(req.params.id), String(req.body?.status || "")) });
  });

  /* ===== المشاكل (قلبك) ===== */
  app.get("/api/problems", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    res.json(listProblems(user.id));
  });
  app.post("/api/problems", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    const { title, detail, area } = req.body || {};
    if (!title) return res.status(400).json({ error: "اكتب المشكلة" });
    res.json({ ok: true, problem: addProblem({ userId: user.id, title, detail, area }) });
  });
  app.put("/api/problems/:id/status", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    res.json({ ok: setProblemStatus(user.id, Number(req.params.id), String(req.body?.status || ""), req.body?.note) });
  });

  /* ===== اسأل دوّنلي (شات سياقي عن اليوميات — بيحافظ على الـ context) ===== */
  app.post("/api/ask", async (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    const { messages, scope, date, from, to, fast } = req.body || {};
    if (!Array.isArray(messages)) return res.status(400).json({ error: "اكتب رسالة" });
    // ناخد آخر ٢٠ رسالة بس (user/assistant) للحفاظ على التوكنز — الـ context مستمر
    const clean = messages
      .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
      .slice(-20)
      .map((m) => ({ role: m.role, content: String(m.content).slice(0, 4000) }));
    if (!clean.length) return res.status(400).json({ error: "اكتب رسالة" });
    const dateOk = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ""));
    if ((scope === "day" && !dateOk(date)) || (scope === "range" && !(dateOk(from) && dateOk(to))))
      return res.status(400).json({ error: "اختار تاريخ صحيح الأول" });
    const contextText = buildAskContext(user.id, scope, date, from, to);
    try {
      const reply = await chatAboutJournal({ messages: clean, contextText, userId: user.id, fast: !!fast });
      // نحفظ الرسالة الجديدة + الرد عشان المحادثة تفضل موجودة بعد الريلود
      const lastUser = [...clean].reverse().find((m) => m.role === "user");
      if (lastUser) addAskMessage(user.id, "user", lastUser.content);
      addAskMessage(user.id, "assistant", reply);
      res.json({ reply });
    } catch (err) {
      console.error("ask error:", err);
      const friendly = aiErrorMessage(err);
      res.status(friendly ? 503 : 500).json({ error: friendly || "حصل خطأ، جرّب تاني" });
    }
  });
  // تاريخ محادثة اسأل دوّنلي (محفوظ)
  app.get("/api/ask/history", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    res.json(listAskMessages(user.id, 200));
  });
  app.delete("/api/ask/history", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    clearAskMessages(user.id);
    res.json({ ok: true });
  });

  // اسأل دوّنلي بالصوت: نفرّغ الصوت ونرد ونحفظ المحادثة
  app.post(
    "/api/ask/voice",
    voiceLimiter,
    express.raw({ type: ["audio/*", "application/octet-stream"], limit: "25mb" }),
    async (req, res) => {
      const user = gate(req, res);
      if (!user) return;
      const buf = req.body;
      if (!Buffer.isBuffer(buf) || !buf.length) return res.status(400).json({ error: "مفيش صوت" });
      const scope = String(req.query.scope || "all");
      const date = String(req.query.date || "");
      if (scope === "day" && !/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: "اختار تاريخ صحيح الأول" });
      const ext = String(req.headers["content-type"] || "").includes("ogg") ? "ogg" : "webm";
      try {
        const transcript = await transcribe(buf, `ask.${ext}`, user.id);
        if (!transcript) return res.status(422).json({ error: "مقدرتش أفهم الصوت، جرّب تاني" });
        const contextText = buildAskContext(user.id, scope, date);
        const messages = [...listAskMessages(user.id, 20), { role: "user", content: transcript }];
        const reply = await chatAboutJournal({ messages, contextText, userId: user.id });
        addAskMessage(user.id, "user", transcript);
        addAskMessage(user.id, "assistant", reply);
        res.json({ transcript, reply });
      } catch (err) {
        console.error("ask voice error:", err);
        res.status(500).json({ error: "حصل خطأ في معالجة الصوت، جرّب تاني" });
      }
    }
  );

  // تحويل رد لصوت (TTS) — للرد الصوتي في الشات
  app.post("/api/tts", voiceLimiter, async (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    const text = String(req.body?.text || "").trim();
    if (!text) return res.status(400).json({ error: "مفيش نص" });
    try {
      const buf = await textToSpeech(text, user.id);
      res.setHeader("Content-Type", "audio/mpeg");
      res.setHeader("Cache-Control", "no-store");
      res.send(buf);
    } catch (err) {
      console.error("tts error:", err);
      res.status(500).json({ error: "فشل تحويل النص لصوت" });
    }
  });

  /* ===== مركز الملفات: رفع (raw) + تصنيف بالرؤية + عرض ===== */
  app.post(
    "/api/files",
    uploadLimiter,
    express.raw({ type: ["image/*", "application/pdf"], limit: "12mb" }),
    async (req, res) => {
      const user = gate(req, res);
      if (!user) return;
      const mime = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
      if (!ALLOWED_UPLOAD.has(mime))
        return res.status(415).json({ error: "النوع ده مش مدعوم — ارفع صورة (PNG/JPG/WEBP) أو PDF" });
      const buf = req.body;
      if (!Buffer.isBuffer(buf) || !buf.length) return res.status(400).json({ error: "مفيش ملف" });
      let rawName;
      try { rawName = decodeURIComponent(String(req.query.name || "ملف")); }
      catch { rawName = "ملف"; }
      const safeName = rawName.replace(/[^\w.\-؀-ۿ ]/g, "_").slice(0, 120) || "ملف";
      const userDir = join(uploadsDir, String(user.id));
      let fullPath = null;
      try {
        mkdirSync(userDir, { recursive: true });
        fullPath = join(userDir, `${Date.now()}-${safeName}`);
        writeFileSync(fullPath, buf);
        let category = mime === "application/pdf" ? "مستند" : "أخرى";
        let description = "";
        if (mime.startsWith("image/")) {
          try {
            const c = await classifyImage({ base64: buf.toString("base64"), mime, userId: user.id });
            category = c.category;
            description = c.description;
          } catch (e) {
            console.error("classify error:", e);
          }
        }
        const file = addFile({ userId: user.id, filename: safeName, mime, size: buf.length, category, description, path: fullPath });
        res.json({ ok: true, file });
      } catch (err) {
        if (fullPath) { try { unlinkSync(fullPath); } catch {} } // منسيبش ملف يتيم من غير صف
        console.error("file upload error:", err);
        res.status(500).json({ error: "حصل خطأ في رفع الملف" });
      }
    }
  );
  app.get("/api/files", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    res.json(listFiles(user.id));
  });
  app.get("/api/files/:id/raw", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    const f = getFile(user.id, Number(req.params.id));
    if (!f || !f.path || !f.path.startsWith(uploadsDir)) return res.status(404).end();
    res.setHeader("Content-Type", f.mime || "application/octet-stream");
    res.setHeader("X-Content-Type-Options", "nosniff");
    // sandbox + default-src none: حتى لو اترفع ملف خبيث، مايشتغلش أي سكربت في الأصل.
    res.setHeader("Content-Security-Policy", "default-src 'none'; img-src 'self'; sandbox");
    res.setHeader("Cache-Control", "private, max-age=86400");
    res.sendFile(f.path);
  });
  app.delete("/api/files/:id", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    const f = getFile(user.id, Number(req.params.id));
    if (f?.path) { try { unlinkSync(f.path); } catch {} }
    res.json({ ok: deleteFile(user.id, Number(req.params.id)) });
  });

  /* ===== تعديل أي عنصر (مرونة التعديل) — PUT /api/<نوع>/:id ===== */
  const updaters = {
    // لو القيد متقيّد في الماكينة على مشروع، التعديل بيروح هناك كمان
    finance: (uid, id, patch) => {
      const ok = updateFinance(uid, id, patch);
      if (ok) {
        markFinanceDirty(uid, id);
        syncFinance(uid, id).catch(() => {});
      }
      return ok;
    },
    health: updateHealth,
    entries: updateEntry,
    tasks: updateTaskFields,
    meals: updateMeal,
    goals: updateGoalMeta,
    ideas: updateIdeaFields,
    problems: updateProblemFields,
    habits: updateHabitFields,
    metrics: updateMetricMeta,
  };
  for (const [kind, fn] of Object.entries(updaters)) {
    app.put(`/api/${kind}/:id`, (req, res) => {
      const user = gate(req, res);
      if (!user) return;
      res.json({ ok: fn(user.id, Number(req.params.id), req.body || {}) });
    });
  }

  // الكومبوزر في الداشبورد: "رتّبهالي" — بيشغّل الـ agent على النص
  app.post("/api/log", async (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    const text = String(req.body?.text || "").trim();
    if (!text) return res.status(400).json({ error: "اكتب حاجة الأول" });
    try {
      const { reply, receipts } = await runAgent({ user, text, kind: "dashboard" });
      res.json({ reply, receipts });
    } catch (err) {
      console.error("dashboard log error:", err);
      const friendly = aiErrorMessage(err);
      res.status(friendly ? 503 : 500).json({ error: friendly || "حصل خطأ أثناء المعالجة، جرّب تاني" });
    }
  });

  // تسجيل صوت من الداشبورد: المتصفح بيبعت الصوت (webm/ogg) كـ raw body،
  // بنفرّغه بـ whisper وبنمرره لنفس الـ agent ونرجّع التفريغ + الرد + الإيصالات.
  app.post(
    "/api/voice",
    voiceLimiter,
    express.raw({ type: ["audio/*", "application/octet-stream"], limit: "25mb" }),
    async (req, res) => {
      const user = gate(req, res);
      if (!user) return;
      const buf = req.body;
      if (!buf || !buf.length) return res.status(400).json({ error: "مفيش صوت" });
      const ext = (req.headers["content-type"] || "").includes("ogg") ? "ogg" : "webm";
      const audioPath = persistAudio(user.id, "voice", ext, buf); // احفظ فورًا قبل أي معالجة
      try {
        const transcript = await transcribe(buf, `voice.${ext}`, user.id);
        if (!transcript) return res.status(422).json({ error: "مقدرتش أفهم الصوت، جرّب تاني — تسجيلك محفوظ عندنا" });
        // منع تكرار: لو نفس التسجيل اتبعت واتعالج قبل كده بدقايق (ريتراي/دبل-سبمت) ماتعالجهوش تاني
        const dup = recentIdenticalConversation(user.id, transcript, 15);
        if (dup) {
          cleanupAudio(audioPath);
          return res.json({ transcript, reply: dup.ai_reply || "التسجيل ده اتسجّل قبل كده ✅", receipts: [], duplicate: true });
        }
        const { reply, receipts } = await runAgent({ user, text: transcript, kind: "voice" });
        cleanupAudio(audioPath); // نجح كله → الخام مبقاش محتاج
        res.json({ transcript, reply, receipts });
      } catch (err) {
        console.error("dashboard voice error:", err, "| الصوت محفوظ في:", audioPath);
        const friendly = aiErrorMessage(err);
        res.status(friendly ? 503 : 500).json({ error: friendly || "حصل خطأ أثناء معالجة الصوت، جرّب تاني — تسجيلك محفوظ عندنا" });
      }
    }
  );

  /* ===== خواطر / عصف ذهني ===== */
  app.get("/api/thoughts", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    res.json(listThoughts(user.id));
  });
  app.post("/api/thoughts", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    const t = addThought(user.id, (req.body || {}).text, "text");
    if (!t) return res.status(400).json({ error: "اكتب خاطرة الأول" });
    res.json({ ok: true, thought: t });
  });
  app.delete("/api/thoughts/:id", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    res.json({ ok: deleteThought(user.id, Number(req.params.id)) });
  });
  app.post(
    "/api/thoughts/voice",
    voiceLimiter,
    express.raw({ type: ["audio/*", "application/octet-stream"], limit: "25mb" }),
    async (req, res) => {
      const user = gate(req, res);
      if (!user) return;
      const buf = req.body;
      if (!buf || !buf.length) return res.status(400).json({ error: "مفيش صوت" });
      const ext = (req.headers["content-type"] || "").includes("ogg") ? "ogg" : "webm";
      const audioPath = persistAudio(user.id, "thought", ext, buf); // احفظ فورًا قبل أي معالجة
      try {
        const transcript = await transcribe(buf, `thought.${ext}`, user.id);
        if (!transcript) return res.status(422).json({ error: "مقدرتش أفهم الصوت، جرّب تاني — تسجيلك محفوظ عندنا" });
        cleanupAudio(audioPath); // نجح → الخام مبقاش محتاج
        const thought = addThought(user.id, transcript, "voice");
        res.json({ transcript, thought });
      } catch (err) {
        console.error("thought voice error:", err, "| الصوت محفوظ في:", audioPath);
        const friendly = aiErrorMessage(err);
        res.status(friendly ? 503 : 500).json({ error: friendly || "حصل خطأ أثناء معالجة الصوت، جرّب تاني — تسجيلك محفوظ عندنا" });
      }
    }
  );

  /* ===== التحليل والتقارير ===== */
  app.get("/api/analyze", async (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    const days = Number(req.query.days) > 0 ? Number(req.query.days) : 7;
    const since = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
    const entries = entriesSince(user.id, since);
    if (!entries.length) return res.json({ analysis: "مفيش تدوينات في الفترة دي." });
    try {
      const analysis = await analyzeEntries(entries, user.id);
      res.json({ analysis });
    } catch (err) {
      console.error("analyze error:", err);
      res.status(500).json({ error: "فشل التحليل" });
    }
  });

  // التقرير الشامل الواحد — من كل كلام المستخدم في الفترة
  app.get("/api/report", async (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    const days = Number(req.query.days) > 0 ? Number(req.query.days) : 30;
    try {
      const data = buildReportData(user.id, days);
      const report = await unifiedReport(data, user.id);
      res.json({ report, data });
    } catch (err) {
      console.error("report error:", err);
      res.status(500).json({ error: "فشل توليد التقرير" });
    }
  });

  // تقرير للدكتور: تلخيص AI + خط زمني للأعراض في فترة المتابعة
  app.get("/api/conditions/:id/report", async (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    const condition = getCondition(user.id, Number(req.params.id));
    if (!condition) return res.status(404).json({ error: "المتابعة مش موجودة" });
    const items = healthBetween(user.id, condition.start_date, condition.end_date);
    try {
      const summary = await doctorReport(condition, items, user.id);
      res.json({ condition, summary, timeline: items });
    } catch (err) {
      console.error("doctor report error:", err);
      res.status(500).json({ error: "فشل توليد التقرير" });
    }
  });

  /* ===== الحذف ===== */
  const deleters = {
    entries: deleteEntry,
    // اللي دوّنلي قيّده في الماكينة بيتمسح من هناك كمان
    finance: (uid, id) => {
      const row = getFinance(uid, id);
      const ok = deleteFinance(uid, id);
      if (ok) forgetFinance(uid, row).catch(() => {});
      return ok;
    },
    health: deleteHealth,
    goals: deleteGoal,
    conversations: deleteConversation,
    conditions: deleteCondition,
    meals: deleteMeal,
    habits: deleteHabit,
    ideas: deleteIdea,
    problems: deleteProblem,
    metrics: deleteMetric,
  };
  for (const [kind, fn] of Object.entries(deleters)) {
    app.delete(`/api/${kind}/:id`, (req, res) => {
      const user = gate(req, res);
      if (!user) return;
      res.json({ ok: fn(user.id, Number(req.params.id)) });
    });
  }

  // إقفال متابعة (خلصت/مش محتاجها)
  app.put("/api/conditions/:id/close", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    res.json({ ok: closeCondition(user.id, Number(req.params.id)) });
  });

  /* ===== ماليات: إضافة يدوية من الداشبورد ===== */
  app.get("/api/finance-categories", (req, res) => {
    if (!gate(req, res)) return;
    res.json(FINANCE_CATEGORIES);
  });

  /* ===== ميزانية وهدف الشهر ===== */
  app.get("/api/finance-budget", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    const month = /^\d{4}-\d{2}$/.test(String(req.query.month || "")) ? req.query.month : localToday().slice(0, 7);
    res.json(getFinanceBudget(user.id, month));
  });
  app.put("/api/finance-budget", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    const { month, budget, goal } = req.body || {};
    const m = /^\d{4}-\d{2}$/.test(String(month || "")) ? month : localToday().slice(0, 7);
    res.json({ ok: true, budget: setFinanceBudget(user.id, m, { budget, goal }) });
  });

  /* ===== 🔁 مصاريف/دخل متكرّر كل شهر ===== */
  app.get("/api/recurring", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    res.json(listRecurring(user.id));
  });
  app.post("/api/recurring", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    const { direction, amount, currency, category, note, day } = req.body || {};
    if (!(Number(amount) > 0)) return res.status(400).json({ error: "المبلغ مطلوب" });
    if (!(Number(day) >= 1 && Number(day) <= 31)) return res.status(400).json({ error: "اليوم من ١ لـ ٣١" });
    res.json({ ok: true, id: addRecurring({ userId: user.id, direction, amount, currency, category, note, day }) });
  });
  app.delete("/api/recurring/:id", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    res.json({ ok: deleteRecurring(user.id, Number(req.params.id)) });
  });

  /* ===== الأصول (دهب / كاش / أصول تانية) + أسعار حيّة ===== */
  app.get("/api/assets", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    res.json({ assets: listAssets(user.id), market: getAssetMarket(), log: listAssetLog(user.id, 100) });
  });
  // أسعار السوق لوحدها (للتحويل في صفحة الفلوس مثلاً)
  // أسعار الدهب في مصر من egypt.gold-price-today.com (جدول: العيار — سعر البيع — سعر الشراء)
  async function fetchEgyptGold() {
    const html = await fetch("https://egypt.gold-price-today.com/", {
      headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" },
      signal: AbortSignal.timeout(10000),
    }).then((r) => r.text());
    const text = html.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
    const i = text.indexOf("سعر البيع سعر الشراء");
    if (i < 0) return null;
    const chunk = text.slice(i, i + 600);
    const num = (x) => Number(String(x).replace(/,/g, ""));
    const out = {};
    for (const m of chunk.matchAll(/عيار (24|21|18|14) ([\d,]+) جنيه ([\d,]+) جنيه/g)) {
      if (!out["k" + m[1]]) out["k" + m[1]] = { sell: num(m[2]), buy: num(m[3]) };
    }
    if (!out.k24 || !out.k24.buy) return null;
    return { ...out, source: "egypt.gold-price-today.com" };
  }
  app.get("/api/market", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    res.json(getAssetMarket());
  });
  app.post("/api/assets", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    const b = req.body || {};
    if (!b.type) return res.status(400).json({ error: "اختار نوع الأصل" });
    res.json({ ok: true, asset: addAsset({ userId: user.id, ...b }) });
  });
  // مسارات محددة قبل /:id عشان متتلخبطش مع :id
  app.post("/api/assets/refresh-prices", async (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    const prev = getAssetMarket();
    let rates = {};
    let goldG24Egp = null;
    try {
      const cr = await fetch("https://open.er-api.com/v6/latest/USD", { signal: AbortSignal.timeout(8000) }).then((r) => r.json());
      const egpPerUsd = cr?.rates?.EGP;
      if (egpPerUsd) {
        rates.EGP = 1;
        rates.USD = egpPerUsd;
        for (const cur of ["EUR", "SAR", "AED", "GBP", "KWD"]) {
          if (cr.rates[cur]) rates[cur] = egpPerUsd / cr.rates[cur]; // جنيه لكل وحدة عملة
        }
      }
    } catch (e) { console.error("rates fetch failed:", e?.message); }
    let goldIntlG24Egp = null;
    try {
      const g = await fetch("https://api.gold-api.com/price/XAU", { signal: AbortSignal.timeout(8000) }).then((r) => r.json());
      const usdPerOz = g?.price;
      const usdEgp = rates.USD || prev.rates?.USD;
      if (usdPerOz && usdEgp) goldIntlG24Egp = (usdPerOz / 31.1035) * usdEgp; // السعر العالمي — للمرجع بس
    } catch (e) { console.error("gold fetch failed:", e?.message); }
    // سعر مصر: سعر الشراء عند الصاغة (اللي بيدفعوه لك لما تبيع) — هو اللي بنحسب بيه الثروة
    let goldLocal = null;
    try {
      goldLocal = await fetchEgyptGold();
      const ref = goldIntlG24Egp || prev.goldG24Egp;
      if (goldLocal && ref && (goldLocal.k24.buy < ref * 0.7 || goldLocal.k24.buy > ref * 1.5)) {
        console.error("egypt gold price looks wrong:", goldLocal.k24, "ref", ref);
        goldLocal = null;
      }
    } catch (e) { console.error("egypt gold fetch failed:", e?.message); }
    if (goldLocal) goldG24Egp = goldLocal.k24.buy;
    else if (goldIntlG24Egp) goldG24Egp = goldIntlG24Egp;
    const market = setAssetMarket({
      goldG24Egp: goldG24Egp ?? prev.goldG24Egp,
      goldSource: goldLocal ? "egypt" : goldIntlG24Egp ? "intl" : prev.goldSource,
      goldLocal: goldLocal || null,
      goldIntlG24Egp: goldIntlG24Egp ?? null,
      rates: Object.keys(rates).length ? { ...prev.rates, ...rates } : prev.rates,
    });
    res.json(market);
  });
  app.put("/api/assets/market", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    const prev = getAssetMarket();
    const { goldG24Egp, rates } = req.body || {};
    const manual = goldG24Egp != null && goldG24Egp !== "";
    res.json(setAssetMarket({
      ...prev,
      goldSource: manual ? "manual" : prev.goldSource,
      goldG24Egp: manual ? Number(goldG24Egp) : prev.goldG24Egp,
      rates: { ...prev.rates, ...(rates || {}) },
    }));
  });
  app.put("/api/assets/:id", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    res.json({ ok: updateAsset(user.id, Number(req.params.id), req.body || {}) });
  });
  app.delete("/api/assets/:id", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    res.json({ ok: deleteAsset(user.id, Number(req.params.id)) });
  });
  app.post("/api/finance", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    const { entryDate, direction, amount, currency, category, note } = req.body || {};
    if (amount == null || amount === "" || isNaN(Number(amount)))
      return res.status(400).json({ error: "المبلغ مطلوب" });
    const id = addFinance({
      userId: user.id,
      entryDate: entryDate || localToday(),
      direction,
      amount,
      currency,
      category,
      note,
    });
    res.json({ ok: true, id });
  });

  /* ===== 💼 المشاريع + 💸 ماليات المحتوى: نفس API الماكينة تحت /api/w (لصاحب الشغل بس) ===== */
  const workGate = (req, res) => {
    const user = gate(req, res);
    if (!user) return null;
    if (!workOn(user.id)) {
      res.status(403).json({ ok: false, error: "الصفحة دي لصاحب الشغل بس" });
      return null;
    }
    return user;
  };
  const wRun = (fn) => async (req, res) => {
    const user = workGate(req, res);
    if (!user) return;
    try {
      const out = await fn(user.id, req);
      res.json(out === undefined ? { ok: true } : out);
    } catch (e) {
      res.status(400).json({ ok: false, error: e.message });
    }
  };
  app.get("/api/w/work", wRun((u) => WP.workList(u)));
  app.get("/api/w/finance", wRun((u) => WP.financeRows(u)));
  app.post("/api/w/finance", wRun(async (u, req) => ({ ok: true, id: await WP.finSave(u, req.body || {}) })));
  app.delete("/api/w/finance", wRun(async (u, req) => ({ ok: await WP.finDelete(u, req.query.id) })));
  app.post("/api/w/link", wRun(async (u, req) => { await WP.finLink(u, req.body?.id, String(req.body?.deal_id || "")); }));
  app.post("/api/w/deal", wRun(async (u, req) => ({ ok: true, id: await WP.dealSave(u, req.body || {}) })));
  app.delete("/api/w/deal", wRun(async (u, req) => { await WP.dealDelete(u, String(req.query.id || "")); }));
  app.post("/api/w/client", wRun((u, req) => ({ ok: true, id: WP.clientSave(u, req.body || {}) })));
  app.delete("/api/w/client", wRun((u, req) => { WP.clientDelete(u, String(req.query.id || "")); }));
  app.post("/api/w/staff", wRun((u, req) => ({ ok: true, id: WP.staffSave(u, req.body || {}) })));
  app.delete("/api/w/staff", wRun((u, req) => { WP.staffDelete(u, String(req.query.id || "")); }));
  app.post("/api/w/deals/order", wRun((u, req) => { WP.dealsOrder(u, req.body?.ids); }));
  app.get("/api/w/content", wRun((u) => WP.contentList(u)));
  app.post("/api/w/content", wRun((u, req) => ({ ok: true, id: WP.contentSave(u, req.body || {}) })));
  app.delete("/api/w/content", wRun((u, req) => ({ ok: WP.contentDelete(u, req.query.id) })));

  /* ===== صحة: إضافة يدوية ===== */
  app.post("/api/health", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    const { entryDate, category, detail, bodyRegion } = req.body || {};
    if (!detail) return res.status(400).json({ error: "الوصف مطلوب" });
    const id = addHealth({ userId: user.id, entryDate, category, detail, bodyRegion });
    res.json({ ok: true, id });
  });

  /* ===== عادات: إنشاء/تسجيل/إلغاء تسجيل من الداشبورد ===== */
  app.post("/api/habits", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    const { title, kind, emoji, note } = req.body || {};
    if (!title) return res.status(400).json({ error: "اسم العادة مطلوب" });
    const habit = addHabit({ userId: user.id, title, kind, emoji, note });
    res.json({ ok: true, habit });
  });
  app.post("/api/habits/:id/log", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    const { date } = req.body || {};
    res.json({ ok: true, ...logHabit(Number(req.params.id), date) });
  });
  app.delete("/api/habits/:id/log", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    const date = req.query.date || localToday();
    res.json({ ok: unlogHabit(Number(req.params.id), date) });
  });

  /* ===== أهداف: إنشاء/تعديل يدوي من الداشبورد ===== */
  app.post("/api/goals", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    const { title, target, unit, note, period, deadline } = req.body || {};
    if (!title) return res.status(400).json({ error: "العنوان مطلوب" });
    const g = applyGoal({
      userId: user.id,
      title,
      target: target != null && target !== "" ? Number(target) : null,
      unit: unit || null,
      note: note || null,
      period: period || null,
      deadline: deadline || null,
    });
    res.json({ ok: true, goal: g });
  });
  app.put("/api/goals/:id/current", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    const { current } = req.body || {};
    res.json({ ok: setGoalCurrent(user.id, Number(req.params.id), Number(current) || 0) });
  });

  // سجل تقدّم الهدف (إمتى زوّدت كام)
  app.get("/api/goals/:id/log", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    res.json(goalLog(user.id, Number(req.params.id)));
  });
  // حذف بند من سجل الهدف (بيطرح الدلتا من رصيد الهدف)
  app.delete("/api/goals/log/:logId", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    res.json({ ok: deleteGoalLog(user.id, Number(req.params.logId)) });
  });
  // تعديل بند في سجل الهدف (التفاصيل و/أو المبلغ)
  app.put("/api/goals/log/:logId", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    const { delta, note } = req.body || {};
    res.json({ ok: updateGoalLog(user.id, Number(req.params.logId), { delta, note }) });
  });

  /* ===== المتتبِّعات اليومية (أرقام يومية) ===== */
  app.get("/api/metrics", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    res.json(listMetricsWithStats(user.id));
  });
  app.post("/api/metrics", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    const { title, value, unit, emoji, daily_target, date, note } = req.body || {};
    if (!title) return res.status(400).json({ error: "العنوان مطلوب" });
    // لو مفيش قيمة → ننشئ المتتبِّع بس (من غير ما نسجّل صفر وهمي لليوم)
    const hasValue = value !== "" && value != null;
    const m = hasValue
      ? logMetric({ userId: user.id, title, value, unit, emoji, dailyTarget: daily_target, date, note })
      : upsertMetric({ userId: user.id, title, unit, emoji, dailyTarget: daily_target });
    res.json({ ok: !!m, metric: m });
  });
  // تسجيل/تعديل قيمة يوم معيّن (من الواجهة) — قيمة فاضية = امسح تسجيل اليوم
  app.post("/api/metrics/:id/day", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    const { date, value, note } = req.body || {};
    res.json({ ok: setMetricDay(user.id, Number(req.params.id), date || null, value, note || null) });
  });
  app.get("/api/metrics/:id/history", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    res.json(metricHistory(user.id, Number(req.params.id)));
  });
  app.delete("/api/metrics/log/:logId", (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    res.json({ ok: deleteMetricLog(user.id, Number(req.params.logId)) });
  });

  /* ===== بلّغ عن مشكلة → نظام البلاغات في سينتاكس أكاديمي =====
     الإرسال من السيرفر (مش من المتصفح) عشان المفتاح السري مايتعرّضش،
     والموضوع بيتحط «دوّنلي» + نسخة التطبيق تلقائيًا عشان نعرف نصلّح بسرعة. */
  app.post("/api/report", reportLimiter, async (req, res) => {
    const user = gate(req, res);
    if (!user) return;
    const message = String(req.body?.message || "").trim();
    if (message.length < 10) return res.status(400).json({ error: "اكتب المشكلة بتفصيل شوية (١٠ حروف على الأقل)" });
    if (message.length > 4000) return res.status(400).json({ error: "البلاغ طويل أوي — اختصره شوية" });
    if (!config.reportSecret) {
      return res.status(503).json({ error: "الإبلاغ مش متظبط على السيرفر (مفيش REPORT_SECRET) — كلّم الدعم مباشرة" });
    }
    let version = "";
    try { version = (await versionStatus({ checkRemote: false }))?.current?.sha || ""; } catch {}
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 15000);
      const r = await fetch(config.reportUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json", "X-Dawenli-Secret": config.reportSecret },
        body: JSON.stringify({
          message,
          name: user.name || "مستخدم دوّنلي",
          email: user.email || "",
          version,
          // مسار داخلي بس (hash أو path) — مانبعتش نص حر يتحوّل لينك في لوحة البلاغات
          page_url: /^[#/][\w\-/#?=&%.]{0,200}$/.test(String(req.body?.page || "")) ? String(req.body.page) : "/",
        }),
        signal: ctrl.signal,
      });
      clearTimeout(t);
      const data = await r.json().catch(() => ({}));
      if (!r.ok || !data.success) {
        console.error("report forward failed:", r.status, data);
        return res.status(502).json({ error: "مقدرتش أبعت البلاغ دلوقتي — جرّب تاني بعد شوية" });
      }
      res.json({ ok: true, message: "وصلنا بلاغك ✅ — شكرًا، هنشوفه ونصلّحه" });
    } catch (err) {
      console.error("report error:", err);
      res.status(502).json({ error: "مقدرتش أبعت البلاغ دلوقتي — جرّب تاني بعد شوية" });
    }
  });

  // معالج أخطاء عام — يرجّع JSON نضيف بدل صفحة HTML أو سوكت معلّق (أخطاء body-parser
  // زي الملف الأكبر من الحد، أو أي throw في middleware).
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    const status = err?.status || err?.statusCode || 500;
    if (status >= 500) console.error("unhandled route error:", err?.message || err);
    res.status(status).json({ error: status === 413 ? "الملف كبير جدًا (الحد ١٢ ميجا)" : "حصل خطأ في الخادم" });
  });

  const ready = () => console.log(`📊 الداشبورد شغّال على http://localhost:${config.port}`);
  if (config.host) app.listen(config.port, config.host, ready);
  else app.listen(config.port, ready);
}
