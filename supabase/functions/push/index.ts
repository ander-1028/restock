// 購清楚 3.4：手機推播（Supabase Edge Function「push」，verify_jwt 關掉，自己檢查身分）
// - App 呼叫（帶登入的 Authorization）：type=test 推給自己；type=added 告訴同一張清單的其他人「加了東西」
// - 排程呼叫（帶 x-cron-secret）：type=cron 檢查「提醒時間到了」和「家人買好了」
// 金鑰放在 Supabase Vault（push_vapid_public、push_vapid_private、push_cron_secret），由 public.push_config() 只給 service role 讀
import webpush from "npm:web-push@3.6.7";
import { createClient } from "npm:@supabase/supabase-js@2";

const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
let CFG: { vapid_public: string; vapid_private: string; cron_secret: string } | null = null;
async function cfg() {
  if (CFG) return CFG;
  const { data, error } = await admin.rpc("push_config");
  if (error || !data) throw new Error("push_config missing");
  CFG = data as any;
  webpush.setVapidDetails("mailto:restock@example.com", CFG!.vapid_public, CFG!.vapid_private);
  return CFG!;
}

const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...CORS, "Content-Type": "application/json" } });
const clip = (s: unknown, n: number) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
const HOUR = 3600e3;

type Payload = { title: string; body: string; url?: string; tag?: string };

async function listDoc(id: string) {
  const { data } = await admin.from("docs").select("id,owner,data").eq("col", "lists").eq("id", id).maybeSingle();
  return data as { id: string; owner: string; data: Record<string, any> } | null;
}
// 這張清單的所有人（建立者＋受邀的人）
async function people(listId: string, owner?: string) {
  const { data } = await admin.from("list_members").select("email,name").eq("list_id", listId);
  const m = new Map<string, string>();
  (data || []).forEach((r: any) => m.set(String(r.email).toLowerCase(), r.name || ""));
  if (owner && !m.has(owner.toLowerCase())) m.set(owner.toLowerCase(), "");
  return m;
}
async function displayName(email: string, names?: Map<string, string>) {
  if (names && names.get(email)) return names.get(email)!;
  const { data } = await admin.from("private_settings").select("display_name").eq("email", email).maybeSingle();
  return (data && (data as any).display_name) || email.split("@")[0];
}
async function sendTo(emails: string[], p: Payload) {
  if (!emails.length) return 0;
  const { data } = await admin.from("push_subs").select("endpoint,sub").in("email", emails);
  let n = 0;
  await Promise.all((data || []).map(async (r: any) => {
    try { await webpush.sendNotification(r.sub, JSON.stringify(p), { TTL: 6 * 3600 }); n++; }
    catch (e: any) { if (e && (e.statusCode === 404 || e.statusCode === 410)) await admin.from("push_subs").delete().eq("endpoint", r.endpoint); else console.error("push failed", e && e.statusCode, e && e.body); }
  }));
  return n;
}
// 同一件事只推一次
async function once(key: string) {
  const { error } = await admin.from("push_log").insert({ key });
  return !error;
}

async function cron() {
  const now = Date.now();
  const { data } = await admin.from("docs").select("id,owner,data").eq("col", "lists");
  let sent = 0;
  for (const l of (data || []) as any[]) {
    const d = l.data || {};
    if (d.sample) continue;
    // 家人買好了：結帳倒數（2 分鐘）結束
    if (d.status === "checkout" && d.notifyAt && d.notifyAt <= now && d.notifyAt > now - 6 * HOUR && await once("done:" + l.id + ":" + d.notifyAt)) {
      const names = await people(l.id, l.owner), who = String(d.checkoutBy || "").toLowerCase();
      const { data: its } = await admin.from("docs").select("data").eq("col", "items").eq("list_id", l.id);
      const all = (its || []).map((r: any) => r.data || {}), b = all.filter((i: any) => i.state === "bought").length, nb = all.length - b;
      const to = [...names.keys()].filter(e => e !== who);
      sent += await sendTo(to, { title: (await displayName(who, names)) + " 買好了「" + clip(d.title, 30) + "」", body: "已買 " + b + " 項" + (nb ? "，沒買到 " + nb + " 項" : ""), url: "./", tag: "done-" + l.id });
    }
    // 提醒時間到了，還沒買完
    if ((d.status || "active") === "active" && d.remindAt && d.remindAt <= now && d.remindAt > now - 6 * HOUR && await once("remind:" + l.id + ":" + d.remindAt)) {
      const names = await people(l.id, l.owner);
      const { data: its } = await admin.from("docs").select("data").eq("col", "items").eq("list_id", l.id);
      const left = (its || []).filter((r: any) => (r.data || {}).state === "todo").length;
      if (left) sent += await sendTo([...names.keys()], { title: "該去買了：「" + clip(d.title, 30) + "」", body: "還有 " + left + " 項沒買", url: "./", tag: "remind-" + l.id });
    }
  }
  return sent;
}

Deno.serve(async req => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  let body: any = {};
  try { body = await req.json(); } catch { body = {}; }
  const c = await cfg();
  if (body.type === "cron") {
    const secret = c.cron_secret;
    if (!secret || req.headers.get("x-cron-secret") !== secret) return json({ error: "forbidden" }, 403);
    return json({ sent: await cron() });
  }
  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  const { data: u } = await admin.auth.getUser(token);
  const me = String(u?.user?.email || "").toLowerCase();
  if (!me) return json({ error: "請先登入" }, 401);
  if (body.type === "test") return json({ sent: await sendTo([me], { title: "購清楚", body: "推播開好了，之後提醒和家人買好了都會跳通知。", url: "./", tag: "test" }) });
  if (body.type === "added") {
    const l = await listDoc(clip(body.listId, 64)); if (!l) return json({ error: "no list" }, 404);
    const names = await people(l.id, l.owner);
    if (!names.has(me)) return json({ error: "forbidden" }, 403);
    const items: string[] = (Array.isArray(body.names) ? body.names : []).slice(0, 5).map((s: unknown) => clip(s, 20)).filter(Boolean);
    const n = Math.max(1, Math.min(99, +body.n || items.length || 1));
    const to = [...names.keys()].filter(e => e !== me);
    return json({ sent: await sendTo(to, { title: (await displayName(me, names)) + " 加了 " + n + " 樣到「" + clip(l.data?.title, 30) + "」", body: items.join("、") + (n > items.length ? "…" : ""), url: "./", tag: "added-" + l.id }) });
  }
  return json({ error: "unknown type" }, 400);
});
