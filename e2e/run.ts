/* Automatic end-to-end test of the meal order page (Stripe version, PR #84):
 * order → Stripe checkout → paid → done page → linked to the Lodgify booking → written to the sheet.
 * Everything outside the app is a fake (e2e/fakes.mjs). Nothing real is charged or written.
 *   npx tsx e2e/run.ts [--no-build] */
import { spawn, execSync, type ChildProcess } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";

const APP = 3997, FAKE = 4998;
const app = `http://127.0.0.1:${APP}`, fake = `http://127.0.0.1:${FAKE}`;
const results: { name: string; ok: boolean }[] = [];
const procs: ChildProcess[] = [];
const stopAll = () => procs.forEach((p) => { try { process.kill(-p.pid!, "SIGTERM"); } catch { /* gone */ } });
async function check(name: string, fn: () => Promise<void>) {
  try { await fn(); results.push({ name, ok: true }); console.log(`PASS ${name}`); }
  catch (e) { results.push({ name, ok: false }); console.log(`FAIL ${name} — ${e instanceof Error ? e.message : e}`); }
}
function must(c: unknown, why: string): asserts c { if (!c) throw new Error(why); }
const jst = (days: number) => new Date(Date.now() + 9 * 3600e3 + days * 86400e3).toISOString().slice(0, 10);
const post = async (path: string, body: unknown) => { const r = await fetch(app + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }); return { status: r.status, json: (await r.json().catch(() => ({}))) as Record<string, unknown> }; };
type State = { sessions: { id: string; amount_total: number; metadata: Record<string, string> }[]; intents: { id: string; metadata: Record<string, string> }[]; writes: { action: string; rows: Record<string, unknown>[] }[] };
const state = async () => (await (await fetch(fake + "/__state")).json()) as State;
const waitFor = async (url: string, ms: number) => { const end = Date.now() + ms; while (Date.now() < end) { try { await fetch(url); return; } catch { await new Promise((r) => setTimeout(r, 500)); } } throw new Error("not up " + url); };

async function main() {
  rmSync("e2e/.out", { recursive: true, force: true });
  mkdirSync("e2e/.out", { recursive: true });
  const env = {
    ...process.env, NEXT_TELEMETRY_DISABLED: "1",
    PAYMENT_PROVIDER: "stripe", STRIPE_SECRET_KEY: "sk_test_e2e", STRIPE_API_BASE: `${fake}/v1`,
    SHEET_API_URL: `${fake}/sheet`, SHEET_API_TOKEN: "sheet-token",
    SHEET_WRITE_URL: `${fake}/write`, SHEET_WRITE_TOKEN: "write-token", INBOX_API_URL: `${fake}/inbox`,
    SQUARE_ACCESS_TOKEN: "", SQUARE_LOCATION_ID: "",
  };
  if (!process.argv.includes("--no-build")) { console.log("building…"); execSync("npx next build", { stdio: ["ignore", "ignore", "inherit"], env }); }
  procs.push(spawn("node", ["e2e/fakes.mjs", String(FAKE)], { stdio: "ignore", detached: true }));
  procs.push(spawn("npx", ["next", "start", "-p", String(APP), "-H", "127.0.0.1"], { env, stdio: "ignore", detached: true }));
  await waitFor(fake + "/__state", 15000);
  await waitFor(app + "/", 60000);

  const arrival = jst(10), night2 = jst(11);
  const booking = "5123456789";
  await fetch(fake + "/__bookings", { method: "POST", body: JSON.stringify([{ id: 1, arrival, departure: jst(12), status: "Booked", source_text: `${booking}|Booking.com`, guest: { name: "John Smith" }, rooms: [{ room_type_id: 860952, people: 2 }] }]) });
  const order = { booking, lastName: "Smith", arrival, nights: 2, guests: 2, email: "john@example.com", lines: [{ date: arrival, optionId: "Dinner - Chicken Hot Pot (for 2)", sets: 1 }, { date: night2, optionId: "Breakfast - Ochazuke (for 2)", sets: 1 }] };
  let url = "";

  await check("注文ページが開く", async () => { const r = await fetch(app + "/order"); must(r.status === 200, `status ${r.status}`); });
  await check("決済画面が作られ、金額はメニューシートの値（¥6,000＋¥3,000）", async () => {
    const r = await post("/api/order/checkout", { ...order, price: 1 });
    must(r.status === 200 && typeof r.json.url === "string", JSON.stringify(r.json));
    url = String(r.json.url);
    const s = (await state()).sessions.find((x) => url.endsWith(x.id))!;
    must(s.amount_total === 9000, `金額 ${s.amount_total}`);
    must(s.metadata.booking === booking && s.metadata.src === "kashiwaya-order", "予約番号の印が無い");
  });
  await check("締切（3日前）を過ぎた夜は注文できない", async () => {
    const r = await post("/api/order/checkout", { ...order, arrival: jst(1), lines: [{ date: jst(1), optionId: "Dinner - Chicken Hot Pot (for 2)", sets: 1 }] });
    must(r.status === 400 && String(r.json.error).includes("closed"), JSON.stringify(r.json));
  });
  await check("支払い後の画面「your meals are booked」", async () => {
    const cs = url.split("/").pop()!;
    const p = (await (await fetch(`${fake}/__pay/${cs}`, { method: "POST" })).json()) as { success_url: string };
    const u = new URL(p.success_url);
    const html = await (await fetch(app + u.pathname + u.search)).text();
    must(html.includes("your meals are booked"), "確定の文が無い");
  });
  await check("支払い直後に、予約（Lodgify・予約番号）へ自動で紐づき、DMからの食事注文とCleaningOverrideに書かれる（AIなし）", async () => {
    let st: State | null = null;
    for (let i = 0; i < 30; i++) { st = await state(); if (st.writes.length >= 2) break; await new Promise((r) => setTimeout(r, 500)); }
    const dm = st!.writes.find((w) => w.action === "dmOrder.append");
    const ov = st!.writes.find((w) => w.action === "override.append");
    must(dm && ov, `書き込み ${JSON.stringify(st!.writes.map((w) => w.action))}`);
    must(dm.rows.length === 2 && dm.rows.every((r) => r.guest === "John Smith" && r.room === "2F" && r.status === "有効"), JSON.stringify(dm.rows));
    must(dm.rows.some((r) => r.item === "鶏鍋" && r.date === arrival) && dm.rows.some((r) => r.item === "朝食" && r.date === night2), "品目か日付が違う");
    must(ov.rows.some((r) => String(r.meal).includes("(paid) Chicken Hot Pot(2人前)")), JSON.stringify(ov.rows));
    must(st!.intents.some((pi) => pi.metadata.logged === "1"), "紐づけ済みの印が無い");
  });
  await check("定時の紐づけをもう一度呼んでも、二重に書かない", async () => {
    const before = (await state()).writes.length;
    const r = await post("/api/order/link", { token: "write-token" });
    must(r.status === 200, `status ${r.status} ${JSON.stringify(r.json)}`);
    must((await state()).writes.length === before, "二重に書いた");
  });
  await check("合言葉が違うと定時の紐づけは断る", async () => {
    const r = await post("/api/order/link", { token: "nope" });
    must(r.status === 401, `status ${r.status}`);
  });

  const bad = results.filter((r) => !r.ok);
  console.log(`\n${results.length - bad.length}/${results.length} passed`);
  stopAll();
  process.exit(bad.length ? 1 : 0);
}
main().catch((e) => { console.error(e); stopAll(); process.exit(2); });
