import { kindOf, splitBooking, buildPrompt } from "./prompt.ts";
// Supabase Edge Function: super-api (YCloud bot)
// بيستقبل رسالة واتساب من YCloud، يجيب بيانات العميل من Supabase، يسأل Gemini، ويرد عبر YCloud.

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SB_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const GEMINI_KEY = Deno.env.get("GEMINI_API_KEY")!;
const GEMINI_MODEL = Deno.env.get("GEMINI_MODEL") || "gemini-3.5-flash";
const YCLOUD_KEY = Deno.env.get("YCLOUD_API_KEY")!;
const SHOP_URL = Deno.env.get("SHOP_URL") || "";
const BOT_SECRET = Deno.env.get("BOT_SECRET")!;
const TG_ADMIN_BOT_TOKEN = Deno.env.get("TG_ADMIN_BOT_TOKEN") || ""; // بوت إشعاراتك إنت (push-notify). ممنوع يتربط كبوت عميل

const today = () => new Date().toLocaleDateString("en-CA", { timeZone: "Africa/Cairo" });
const expired = (c: any) => !!c.sub_ends_at && String(c.sub_ends_at) < today();
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, content-type, apikey", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const jres = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...cors, "Content-Type": "application/json" } });

const sbHeaders = { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}` };

// سر ويبهوك تليجرام لكل عميل لوحده (HMAC من BOT_SECRET). بيتبعت في هيدر من تليجرام نفسه (secret_token)،
// فمش بيظهر في رابط الويبهوك. قبل كده الرابط كان فيه BOT_SECRET نفسه، وأي عميل معاه توكن بوته
// كان يقدر يشوفه من getWebhookInfo ويزوّر طلبات على عملاء تانيين.
async function tgSecret(cid: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(BOT_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode("tg:" + cid)));
  return Array.from(sig).map((b) => b.toString(16).padStart(2, "0")).join("");
}
// توقيع ويبهوك YCloud (اختياري: يشتغل لما تضيف Secret باسم YCLOUD_WEBHOOK_SECRET). الهيدر: t=<وقت>,s=<hex HMAC-SHA256 لـ "t.body">
const YC_WH_SECRET = Deno.env.get("YCLOUD_WEBHOOK_SECRET") || "";
async function ycSigOk(hdr: string, raw: string): Promise<boolean> {
  const t = /(?:^|,)\s*t=(\d+)/.exec(hdr)?.[1], sig = /(?:^|,)\s*s=([0-9a-f]+)/i.exec(hdr)?.[1];
  if (!t || !sig || Math.abs(Date.now() / 1000 - Number(t)) > 600) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(YC_WH_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = Array.from(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${t}.${raw}`)))).map((b) => b.toString(16).padStart(2, "0")).join("");
  return safeEq(mac.toLowerCase(), sig.toLowerCase());
}
function safeEq(a: string, b: string) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

async function sbGet(path: string) {
  const r = await fetch(`${SB_URL}/rest/v1/${path}`, { headers: sbHeaders });
  if (!r.ok) throw new Error(`Supabase ${r.status}: ${await r.text()}`);
  return await r.json();
}

async function sendWhatsApp(from: string, to: string, body: string) {
  const r = await fetch("https://api.ycloud.com/v2/whatsapp/messages/sendDirectly", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-API-Key": YCLOUD_KEY },
    body: JSON.stringify({ from, to, type: "text", text: { body } }),
  });
  if (!r.ok) throw new Error(`YCloud ${r.status}: ${await r.text()}`);
}

async function saveBooking(c: any, contact: string, d: any): Promise<void> {
  const kind = kindOf(c);
  if (kind === "none" || !d || d.consent !== true) return;
  const k = d.kind === "request" ? "request" : "booking";
  if (k !== kind) return; // البوت مش مسموح يفتح نوع غير نوع النشاط
  const cl = (x: any, n: number) => String(x ?? "").replace(/[\u0000-\u001f]+/g, " ").trim().slice(0, n);
  const name = cl(d.name, 80), service = cl(d.service, 120), notes = cl(d.notes, 300);
  const phone = cl(String(contact || "").replace(/^tg:/, "").replace(/[^\d+]/g, ""), 30);
  if (name.length < 2) return;
  const todayStr = today(), max = new Date(Date.now() + 60 * 864e5).toLocaleDateString("en-CA", { timeZone: "Africa/Cairo" });
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(d.date || "")) && String(d.date) >= todayStr && String(d.date) <= max ? String(d.date) : null;
  const SL: Record<string, string> = { am: "صباحاً", pm: "بعد الظهر", ev: "مساءً", any: "أي وقت مناسب" };
  const slot = SL[String(d.slot || "any")] || SL.any;
  const nt = [date ? `📅 ${date.split("-").reverse().join("/")} • ${slot}` : `🕒 ${slot} (اليوم غير محدد)`, notes, "💬 اتسجّل من المحادثة"].filter(Boolean).join("\n").slice(0, 500);
  try {
    if (phone) { // منع التكرار: نفس الرقم + نفس النوع في آخر 15 دقيقة
      const tail = phone.replace(/\D/g, "").slice(-8);
      const since = new Date(Date.now() - 15 * 60000).toISOString();
      const ex = await sbGet(`orders?client_id=eq.${c.id}&kind=eq.${k}&created_at=gte.${since}&select=cust_phone&limit=20`);
      if (tail && ex.some((o: any) => String(o.cust_phone || "").replace(/\D/g, "").slice(-8) === tail)) return;
    }
    const r = await fetch(`${SB_URL}/rest/v1/orders`, {
      method: "POST", headers: { ...sbHeaders, "Content-Type": "application/json", Prefer: "return=minimal" },
      body: JSON.stringify({
        client_id: c.id, cust_name: name, cust_phone: phone, address: "", notes: nt,
        lines: [{ name: service || (k === "booking" ? "حجز موعد" : "طلب خدمة"), price: "", q: 1 }], total: 0,
        kind: k, appt_date: date, appt_slot: slot, consent_at: new Date().toISOString(), lang: "ar",
      }),
    });
    if (!r.ok) throw new Error(`orders ${r.status}: ${(await r.text()).slice(0, 150)}`);
  } catch (e) {
    console.error("saveBooking", e);
    // احتياطي: لو setup23 ما اتشغلش، الطلب ما يضيعش: يوصل إشعار بالتفاصيل
    await notify(c.id, k === "booking" ? "📅 طلب حجز من المحادثة" : "🛠️ طلب خدمة من المحادثة", `${name} • ${phone} • ${service} • ${nt}`.slice(0, 300), phone);
  }
}

// ذاكرة المحادثة: آخر رسائل كل زبون (7 أيام) عشان البوت يفتكر ويرد بسلاسة
async function loadMem(cid: string, contact: string): Promise<any[]> {
  try {
    const r = await sbGet(`chat_memory?client_id=eq.${cid}&contact=eq.${encodeURIComponent(contact)}&select=history,updated_at&limit=1`);
    if (!r[0] || Date.now() - new Date(r[0].updated_at).getTime() > 7 * 864e5) return [];
    return Array.isArray(r[0].history) ? r[0].history : [];
  } catch { return []; }
}
async function saveMem(cid: string, contact: string, hist: any[], q: string, a: string) {
  try {
    const h = [...hist, { role: "user", parts: [{ text: q }] }, { role: "model", parts: [{ text: a }] }].slice(-12);
    await fetch(`${SB_URL}/rest/v1/chat_memory`, { method: "POST", headers: { ...sbHeaders, "Content-Type": "application/json", Prefer: "resolution=merge-duplicates" }, body: JSON.stringify({ client_id: cid, contact, history: h, updated_at: new Date().toISOString() }) });
  } catch (e) { console.error("mem", e); }
}

// سلسلة موديلات: لو الأساسي وقع (503 ضغط / 429 حد) ننتقل للي بعده، مع انتظار بسيط بين المحاولات.
// تقدر تغيّر الترتيب من Secrets: GEMINI_MODEL و GEMINI_MODEL_2 و GEMINI_MODEL_3
const MODELS = [GEMINI_MODEL, Deno.env.get("GEMINI_MODEL_2") || "gemini-3.5-flash", Deno.env.get("GEMINI_MODEL_3") || "gemini-3.1-flash-lite", "gemini-flash-latest"]
  .filter((m, i, a) => m && a.indexOf(m) === i);
const noThink = new Set<string>(); // موديلات رفضت إعداد التفكير: نكمّل معاها من غيره
const sleep = (ms: number) => new Promise((x) => setTimeout(x, ms));
async function askGemini(system: string, text: string, hist: any[] = []): Promise<string> {
  let lastErr = "";
  const errs: string[] = [];
  const t0 = Date.now();
  for (let round = 0; round < 2; round++) {
    for (const model of MODELS) {
      if (Date.now() - t0 > 45000) throw new Error(lastErr || "Gemini timeout"); // ما نخليش الزبون يستنى أكتر من كده
      try {
        const gc: any = { temperature: 0.4, maxOutputTokens: 1500 };
        if (!noThink.has(model)) gc.thinkingConfig = { thinkingLevel: "low" }; // رد أسرع: تفكير أقل
        const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": GEMINI_KEY },
          body: JSON.stringify({ systemInstruction: { parts: [{ text: system }] }, contents: [...hist, { role: "user", parts: [{ text }] }], generationConfig: gc }),
          signal: AbortSignal.timeout(15000),
        });
        if (!r.ok) {
          const body = await r.text();
          if (r.status === 400 && /thinking/i.test(body) && !noThink.has(model)) { noThink.add(model); continue; } // الموديل مش بيدعم الإعداد: جرّبه من غيره
          const em = `${model} ${r.status}: ${body.slice(0, 120)}`; errs.push(em); lastErr = errs.join(" | ").slice(-300);
          console.error(em);
          continue; // أي خطأ: جرّب الموديل اللي بعده فوراً
        }
        const j = await r.json();
        const out = (j.candidates?.[0]?.content?.parts || []).map((p: any) => p.text || "").join("").trim();
        if (out) return out;
        lastErr = `Gemini ${model} empty (${j.candidates?.[0]?.finishReason || j.promptFeedback?.blockReason || "?"})`;
      } catch (e) { lastErr = `Gemini ${model} fetch: ${e}`; }
    }
    await sleep(1500); // كل الموديلات مشغولة: استنى ثانية ونص وجرّب الدورة تاني
  }
  throw new Error(lastErr || "Gemini failed");
}

// حد الرسائل: في القاعدة (30/ساعة لكل زبون + سقف يومي لكل عميل). لو القاعدة مش متاحة نرجع لعدّاد محلي.
const hits = new Map<string, number[]>();
function limitedLocal(k: string) {
  const n = Date.now();
  const a = (hits.get(k) || []).filter((t) => n - t < 3600000);
  a.push(n);
  hits.set(k, a);
  return a.length > 30;
}
async function limited(cid: string, contact: string): Promise<boolean> {
  try {
    const r = await fetch(`${SB_URL}/rest/v1/rpc/bot_allow`, { method: "POST", headers: { ...sbHeaders, "Content-Type": "application/json" }, body: JSON.stringify({ p_client: cid, p_contact: contact }) });
    if (!r.ok) throw new Error(String(r.status));
    return (await r.json()) !== true;
  } catch (e) { console.error("bot_allow", e); return limitedLocal(cid + ":" + contact); }
}

async function notify(client_id: string, title: string, body: string, phone: string) {
  try {
    await fetch(`${SB_URL}/rest/v1/notifications`, {
      method: "POST",
      headers: { ...sbHeaders, "Content-Type": "application/json", Prefer: "return=minimal" },
      body: JSON.stringify({ client_id, kind: "msg", title, body: body.slice(0, 200), phone }),
    });
  } catch (e) { console.error("notify error:", e); }
}


// ---------- الرسائل الصوتية: نحوّلها لنص بـ Gemini ونكمّل زي أي رسالة عادية ----------
// حدود: 60 ثانية و2MB للتسجيل الواحد. لو حصل أي خطأ بنرجّع "" والبوت يطلب كتابة (زي زمان).
const VOICE_MAX = 2_000_000;
async function transcribe(bytes: Uint8Array, mime: string): Promise<string> {
  if (!bytes.length || bytes.length > VOICE_MAX) return "";
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  const data = btoa(bin);
  const mt = String(mime || "audio/ogg").split(";")[0].trim() || "audio/ogg";
  for (const model of MODELS) {
    try {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": GEMINI_KEY },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [
            { text: "ده تسجيل صوتي من زبون بيكلّم نشاط تجاري بالعربي (غالباً مصري). اكتب بالظبط الكلام اللي اتقال بنفس الكلمات، من غير أي شرح أو إضافة أو ترجمة. لو مفيش كلام واضح اكتب بس: [غير واضح]" },
            { inline_data: { mime_type: mt, data } },
          ] }],
          generationConfig: { temperature: 0, maxOutputTokens: 400 },
        }),
        signal: AbortSignal.timeout(20000),
      });
      if (!r.ok) { console.error("transcribe", model, r.status, (await r.text()).slice(0, 150)); continue; }
      const j = await r.json();
      const t = (j.candidates?.[0]?.content?.parts || []).map((p: any) => p.text || "").join("").trim();
      if (!t || t.includes("[غير واضح]")) return "";
      return t.slice(0, 1000);
    } catch (e) { console.error("transcribe error:", e); }
  }
  return "";
}
// واتساب (YCloud): الرسالة الصوتية فيها audio.link. نبعت مفتاح YCloud بس لو الرابط على دومين ycloud.
async function waAudioText(a: any): Promise<string> {
  try {
    const link = String(a?.link || "");
    if (!/^https:\/\//i.test(link)) return "";
    const host = new URL(link).hostname;
    const headers: Record<string, string> = /(^|\.)ycloud\.com$/i.test(host) ? { "X-API-Key": YCLOUD_KEY } : {};
    const r = await fetch(link, { headers, signal: AbortSignal.timeout(10000) });
    if (!r.ok) { console.error("wa audio fetch", r.status); return ""; }
    const b = new Uint8Array(await r.arrayBuffer());
    return await transcribe(b, a?.mime_type || r.headers.get("content-type") || "audio/ogg");
  } catch (e) { console.error("wa audio error:", e); return ""; }
}
// تليجرام: voice أو audio. getFile ثم تنزيل الملف.
async function tgAudioText(token: string, media: any): Promise<string> {
  try {
    if (!media?.file_id || (media.file_size && media.file_size > VOICE_MAX) || (media.duration && media.duration > 60)) return "";
    const g = await (await fetch(`https://api.telegram.org/bot${token}/getFile?file_id=${encodeURIComponent(media.file_id)}`, { signal: AbortSignal.timeout(8000) })).json();
    const fp = g?.result?.file_path;
    if (!fp) return "";
    const r = await fetch(`https://api.telegram.org/file/bot${token}/${fp}`, { signal: AbortSignal.timeout(10000) });
    if (!r.ok) return "";
    return await transcribe(new Uint8Array(await r.arrayBuffer()), media.mime_type || "audio/ogg");
  } catch (e) { console.error("tg audio error:", e); return ""; }
}
const VOICE_FAIL = "مش قادر أسمع التسجيل كويس 🙏 ممكن تكتبلي سؤالك؟";

async function handle(m: any) {
  const business = String(m.to || "");
  const customer = String(m.from || "");
  const digits = business.replace(/\D/g, "");
  const variants = [business, "+" + digits, digits].filter((v, i, a) => v && a.indexOf(v) === i);
  const filter = encodeURIComponent(`in.(${variants.map((v) => `"${v}"`).join(",")})`);
  console.log("inbound", { to: business, from: customer, type: m.type });

  let clients = await sbGet(`clients?phone_number_id=${filter}&select=*&limit=1`);
  if (!clients[0]) {
    // احتياطي: قارن آخر 10 أرقام
    const all = await sbGet(`clients?select=*&phone_number_id=not.is.null&limit=200`);
    const tail = digits.slice(-10);
    clients = all.filter((x: any) => String(x.phone_number_id || "").replace(/\D/g, "").slice(-10) === tail);
  }
  const c = clients[0];
  if (!c) { console.log("NO CLIENT matches number:", business); return; }
  if (c.active === false) { console.log("client is paused:", c.name); return; }
  if (expired(c)) { console.log("subscription expired:", c.name); return; }
  console.log("client found:", c.name);

  const from = business.startsWith("+") ? business : "+" + digits;

  if (await limited(c.id, customer)) { console.log("rate limited:", customer); return; }
  let q = "", voice = false;
  if (m.type === "text" && m.text?.body) q = String(m.text.body).slice(0, 1000);
  else if (m.type === "audio" && m.audio) {
    q = await waAudioText(m.audio); voice = true;
    if (!q) { await sendWhatsApp(from, customer, VOICE_FAIL); return; }
  } else {
    await sendWhatsApp(from, customer, "ممكن تكتبلي سؤالك في رسالة نصية أو صوتية؟ 🙏");
    return;
  }
  await notify(c.id, "💬 رسالة واتساب جديدة", (voice ? "🎤 " : "") + q, customer);

  try {
    const [items, faqs] = await Promise.all([
      sbGet(`items?client_id=eq.${c.id}&select=name,price,descr,ok`),
      sbGet(`faqs?client_id=eq.${c.id}&select=q,a`),
    ]);
    const hist = await loadMem(c.id, customer);
    const raw = await askGemini(buildPrompt(c, items, faqs), q, hist);
    const { text: reply, data: bk } = splitBooking(raw);
    await sendWhatsApp(from, customer, reply);
    await saveMem(c.id, customer, hist, q, reply);
    if (bk) await saveBooking(c, customer, bk);
    console.log("reply sent");
  } catch (e) {
    console.error("bot error:", e);
    await notify(c.id, "⚠️ عطل في رد البوت", String(e).slice(0, 190), "");
    await sendWhatsApp(from, customer, "حصل عطل بسيط عندنا، جرب تبعت تاني بعد شوية 🙏");
  }
}

async function tgSend(token: string, chat: number | string, text: string) {
  const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chat_id: chat, text }),
  });
  if (!r.ok) throw new Error(`Telegram ${r.status}: ${await r.text()}`);
}

// رسالة جاية من بوت تليجرام خاص بعميل (الويبهوك: ?k=...&c=<client_id>)
async function handleTg(clientId: string, m: any) {
  const c = (await sbGet(`clients?id=eq.${encodeURIComponent(clientId)}&select=*&limit=1`))[0];
  if (!c || !c.tg_token) { console.log("tg: عميل أو توكن مش موجود", clientId); return; }
  if (c.active === false || expired(c)) { console.log("tg: اشتراك العميل منتهي أو موقوف", clientId); return; }
  const chat = m.chat?.id;
  if (!chat) return;
  let q = String(m.text || "").slice(0, 1000), voice = false;
  const media = m.voice || m.audio;
  if (!q && !media) { await tgSend(c.tg_token, chat, "ممكن تكتبلي سؤالك في رسالة نصية أو صوتية؟ 🙏"); return; }
  if (q.startsWith("/start")) { await tgSend(c.tg_token, chat, c.greet || "أهلاً بيك! اكتبلي سؤالك."); return; }
  if (await limited(c.id, "tg:" + chat)) return;
  if (!q && media) {
    q = await tgAudioText(c.tg_token, media); voice = true;
    if (!q) { await tgSend(c.tg_token, chat, VOICE_FAIL); return; }
  }
  await notify(c.id, "✈️ رسالة تليجرام جديدة", (voice ? "🎤 " : "") + q, m.from?.username ? "@" + m.from.username : String(chat));
  try {
    const [items, faqs] = await Promise.all([
      sbGet(`items?client_id=eq.${c.id}&select=name,price,descr,ok`),
      sbGet(`faqs?client_id=eq.${c.id}&select=q,a`),
    ]);
    const ck = "tg:" + chat, hist = await loadMem(c.id, ck);
    const raw = await askGemini(buildPrompt(c, items, faqs), q, hist);
    const { text: rep, data: bk } = splitBooking(raw);
    await tgSend(c.tg_token, chat, rep);
    await saveMem(c.id, ck, hist, q, rep);
    if (bk) await saveBooking(c, "", bk); // تليجرام: مفيش رقم، الإشعار بيوصل بالاسم والتفاصيل
  } catch (e) {
    console.error("tg bot error:", e);
    await notify(c.id, "⚠️ عطل في رد البوت", String(e).slice(0, 190), "");
    await tgSend(c.tg_token, chat, "حصل عطل بسيط عندنا، جرب تبعت تاني بعد شوية 🙏").catch(() => {});
  }
}

// بوت إشعاراتك (TG_ADMIN_BOT_TOKEN): لازم الويبهوك بتاعه يشاور على push-notify بس. لو اتربط غلط على super-api هيرد برسايل بوت العميل.
async function adminBotTools(action: string) {
  if (!TG_ADMIN_BOT_TOKEN) return jres({ error: "سر TG_ADMIN_BOT_TOKEN مش موجود في الأسرار" }, 400);
  const want = `${SB_URL}/functions/v1/${Deno.env.get("PUSH_FN") || "smooth-api"}`; // اسم دالة push-notify الحقيقي في Supabase = smooth-api
  const key = Deno.env.get("PUSH_SECRET") || BOT_SECRET;
  const tgc = async (m: string, body?: unknown) => await (await fetch(`https://api.telegram.org/bot${TG_ADMIN_BOT_TOKEN}/${m}`, body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : undefined)).json();
  if (action === "admin_bot_hook") {
    const w = await tgc("setWebhook", { url: `${want}?k=${encodeURIComponent(key)}`, allowed_updates: ["message"], drop_pending_updates: true });
    if (!w.ok) return jres({ error: "تليجرام رفض: " + String(w.description || "").slice(0, 120) }, 400);
  }
  const me = await tgc("getMe");
  const wi = await tgc("getWebhookInfo");
  const cur = String(wi.result?.url || "");
  return jres({ ok: true, bot: me.result?.username || "", points_to_push: cur.startsWith(want + "?k="), points_to_super: cur.includes("/super-api"), has_url: !!cur, pending: wi.result?.pending_update_count || 0, last_error: String(wi.result?.last_error_message || "").slice(0, 150) });
}

// أدوات الاختبار للأدمن (من غير واتساب): bot_test بيجرّب الرد الكامل (البيانات + Gemini) من غير ما يبعت أي رسالة،
// wa_ready بيفحص جاهزية واتساب (الرقم، الاشتراك، المفاتيح، ومفتاح YCloud)
async function botTools(action: string, cid: string, message: string) {
  if (!/^[0-9a-f-]{36}$/.test(cid)) return jres({ error: "bad client" }, 400);
  const c = (await sbGet(`clients?id=eq.${cid}&select=*&limit=1`))[0];
  if (!c) return jres({ error: "العميل مش موجود" }, 404);
  if (action === "bot_test") {
    const q = message.trim().slice(0, 500);
    if (!q) return jres({ error: "اكتب رسالة للتجربة" }, 400);
    const t0 = Date.now();
    try {
      const [items, faqs] = await Promise.all([
        sbGet(`items?client_id=eq.${c.id}&select=name,price,descr,ok`),
        sbGet(`faqs?client_id=eq.${c.id}&select=q,a`),
      ]);
      const reply = splitBooking(await askGemini(buildPrompt(c, items, faqs), q, [])).text; // الاختبار ما بيسجّلش حجز
      return jres({ ok: true, reply, ms: Date.now() - t0, note: expired(c) ? "تنبيه: اشتراك العميل منتهي (البوت الحقيقي مش هيرد)" : c.active === false ? "تنبيه: البوت موقوف للعميل ده" : "" });
    } catch (e) { return jres({ ok: false, error: String(e).slice(0, 300), ms: Date.now() - t0 }, 200); }
  }
  const digits = String(c.phone_number_id || "").replace(/\D/g, "");
  const checks: { ok: boolean; t: string }[] = [
    { ok: !!digits, t: digits ? "رقم واتساب النشاط مسجّل: +" + digits : "رقم واتساب النشاط فاضي (تبويب متقدم)" },
    { ok: c.active !== false, t: c.active !== false ? "البوت شغّال للعميل" : "البوت موقوف للعميل" },
    { ok: !expired(c), t: !expired(c) ? "الاشتراك ساري" : "الاشتراك منتهي" },
    { ok: !!YCLOUD_KEY, t: YCLOUD_KEY ? "مفتاح YCloud موجود في الأسرار" : "مفتاح YCLOUD_API_KEY ناقص في الأسرار" },
    { ok: !!BOT_SECRET, t: BOT_SECRET ? "BOT_SECRET موجود (لازم نفس قيمة ?k= في ويبهوك YCloud)" : "BOT_SECRET ناقص" },
    { ok: !!YC_WH_SECRET, t: YC_WH_SECRET ? "توقيع ويبهوك YCloud مفعّل" : "توقيع ويبهوك YCloud مش مفعّل (اختياري، يزوّد الأمان)" },
  ];
  try {
    const r = await fetch("https://api.ycloud.com/v2/whatsapp/phoneNumbers", { headers: { "X-API-Key": YCLOUD_KEY }, signal: AbortSignal.timeout(8000) });
    const raw = await r.text();
    if (r.status === 401 || r.status === 403) checks.push({ ok: false, t: "YCloud رفض المفتاح (" + r.status + "): جدّد YCLOUD_API_KEY" });
    else if (r.ok) {
      const listed = !!digits && raw.replace(/\D/g, "").includes(digits.slice(-10));
      checks.push({ ok: listed, t: listed ? "الرقم ظاهر في حساب YCloud" : "المفتاح شغّال، لكن الرقم مش ظاهر في حساب YCloud (سجّله هناك الأول)" });
    } else checks.push({ ok: false, t: "فحص YCloud ما اكتملش (كود " + r.status + ")، مش بالضرورة مشكلة" });
  } catch { checks.push({ ok: false, t: "ما قدرتش أوصل لـ YCloud دلوقتي" }); }
  return jres({ ok: true, checks });
}

// من اللوحة (أدمن مسجّل دخول): ربط توكن بوت تليجرام الخاص بالعميل
async function adminAction(req: Request) {
  const auth = req.headers.get("authorization") || "";
  const u = await fetch(`${SB_URL}/auth/v1/user`, { headers: { apikey: SB_KEY, Authorization: auth } });
  if (!u.ok) return jres({ error: "unauthorized" }, 401);
  const user = await u.json();
  const adm = await sbGet(`admins?uid=eq.${user.id}&select=uid`).catch(() => []);
  if (!adm.length) return jres({ error: "forbidden" }, 403);
  const { action, client_id, message } = await req.json().catch(() => ({}));
  if (action === "admin_bot_info" || action === "admin_bot_hook") return await adminBotTools(action);
  if (!["tg_connect", "tg_status", "bot_test", "wa_ready"].includes(action) || !client_id) return jres({ error: "bad request" }, 400);
  if (action === "bot_test" || action === "wa_ready") return await botTools(action, String(client_id), String(message || ""));
  const c = (await sbGet(`clients?id=eq.${encodeURIComponent(client_id)}&select=id,tg_token&limit=1`))[0];
  if (!c?.tg_token) return jres({ error: "احفظ توكن البوت الأول" }, 400);
  if (TG_ADMIN_BOT_TOKEN && c.tg_token === TG_ADMIN_BOT_TOKEN) {
    return jres({ error: "ده بوت إشعاراتك إنت. اعمل بوت جديد من BotFather لكل عميل (ربطه هنا بيوقف إشعاراتك)" }, 400);
  }
  const me = await (await fetch(`https://api.telegram.org/bot${c.tg_token}/getMe`)).json();
  if (!me.ok) return jres({ error: "التوكن غلط، راجعه من BotFather" }, 400);
  const hook = `${SB_URL}/functions/v1/super-api?c=${c.id}`;
  if (action === "tg_connect") {
    const w = await (await fetch(`https://api.telegram.org/bot${c.tg_token}/setWebhook`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: hook, secret_token: await tgSecret(c.id), allowed_updates: ["message"], drop_pending_updates: true }),
    })).json();
    if (!w.ok) return jres({ error: "تليجرام رفض الربط: " + (w.description || "") }, 502);
  }
  // فحص حالة الويبهوك: لو تليجرام بيشتكي من حاجة (مثلاً 401) هتظهر هنا
  const wi = (await (await fetch(`https://api.telegram.org/bot${c.tg_token}/getWebhookInfo`)).json()).result || {};
  // تشخيص الـ401: لو Verify JWT شغّال، بوابة Supabase بترفض طلب تليجرام قبل ما يوصل للكود
  let jwtOn = false;
  try {
    const t = await fetch(hook, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    jwtOn = t.status === 401 && /authorization|jwt/i.test(await t.text());
  } catch { /* تجاهل */ }
  return jres({
    ok: true, username: me.result.username, jwt_on: jwtOn,
    linked: wi.url === hook, pending: wi.pending_update_count || 0,
    last_error: wi.last_error_message || "", last_error_at: wi.last_error_date || null,
  });
}

Deno.serve(async (req) => {
  const url = new URL(req.url);
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const cid = url.searchParams.get("c");

  // 1) بوت تليجرام خاص بعميل: ?c=<client_id> + هيدر السر اللي تليجرام بيبعته
  if (cid) {
    if (req.method !== "POST") return new Response("ok");
    if (!/^[0-9a-f-]{36}$/.test(cid)) return new Response("unauthorized", { status: 401 });
    const got = req.headers.get("x-telegram-bot-api-secret-token") || "";
    if (!safeEq(got, await tgSecret(cid))) {
      console.log("401: bad telegram secret (اضغط «إعادة ربط البوت» من اللوحة)");
      return new Response("unauthorized", { status: 401 });
    }
    let tb: any;
    try { tb = await req.json(); } catch { return new Response("bad json", { status: 400 }); }
    if (tb?.message) {
      const tj = handleTg(cid, tb.message).catch((e) => console.error("tg handle error:", e));
      // @ts-ignore: متاح في Supabase Edge Runtime
      if (typeof EdgeRuntime !== "undefined") EdgeRuntime.waitUntil(tj); else await tj;
    }
    return new Response("ok");
  }

  // 2) من اللوحة (أدمن مسجّل دخول)
  if (url.searchParams.get("k") === null && req.method === "POST") return await adminAction(req);

  // 3) ويبهوك YCloud (واتساب): ?k=BOT_SECRET
  const k = url.searchParams.get("k") || "";
  if (!BOT_SECRET || !safeEq(k, BOT_SECRET)) {
    console.log("401: wrong or missing k in webhook URL");
    return new Response("unauthorized", { status: 401 });
  }
  if (req.method !== "POST") return new Response("ok");
  const raw = await req.text();
  if (YC_WH_SECRET && !(await ycSigOk(req.headers.get("ycloud-signature") || "", raw))) {
    console.log("401: bad YCloud signature");
    return new Response("unauthorized", { status: 401 });
  }
  let body: any;
  try { body = JSON.parse(raw); } catch { return new Response("bad json", { status: 400 }); }
  if (body?.type !== "whatsapp.inbound_message.received" || !body.whatsappInboundMessage) {
    console.log("ignored event:", body?.type);
    return new Response("ignored");
  }
  const job = handle(body.whatsappInboundMessage).catch((e) => console.error("handle error:", e));
  // @ts-ignore: متاح في Supabase Edge Runtime
  if (typeof EdgeRuntime !== "undefined") EdgeRuntime.waitUntil(job); else await job;
  return new Response("ok");
});
