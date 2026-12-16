// Stand-ins for everything the meal order page talks to, for automatic tests only:
//   /v1/...      Stripe (checkout sessions, line items, payment intents)
//   /sheet       SHEET_API_URL  (GET ?part=menu → menu, otherwise → the cleaning board)
//   /inbox       INBOX_API_URL  (POST lodgify.get → bookings / availability)
//   /write       SHEET_WRITE_URL (POST dmOrder.append / override.append …) — captured, not written
// Test-only: POST /__pay/<cs id> (the guest paid), GET /__state, POST /__bookings (set Lodgify bookings)
import http from "node:http";

const port = Number(process.argv[2] || 4998);
const base = `http://127.0.0.1:${port}`;
let n = 0;
const id = (p) => `${p}_test_${(++n).toString().padStart(6, "0")}`;
const sessions = new Map();
const intents = new Map();
const writes = [];
const refunds = [];
const d2 = [];
let bookings = [];
const MENU = [
  { name: "Dinner - Chicken Hot Pot (for 2)", category: "dinner", persons: "2", price: 6000, note: "" },
  { name: "Dinner - Wagyu Sukiyaki (for 2)", category: "dinner", persons: "2", price: 10000, note: "" },
  { name: "Breakfast - Ochazuke (for 2)", category: "breakfast", persons: "2", price: 3000, note: "" },
];

function nest(params) {
  const out = {};
  for (const [k, v] of params) {
    const parts = k.replace(/\]/g, "").split("[");
    let o = out;
    parts.forEach((p, i) => { if (i === parts.length - 1) o[p] = v; else o = o[p] ??= {}; });
  }
  return out;
}
const list = (o) => (o ? Object.keys(o).sort((a, b) => a - b).map((k) => o[k]) : []);
const send = (res, code, body) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
const view = (s, expandPi) => {
  const v = { ...s };
  delete v._items; delete v._pi_meta;
  if (s.payment_intent && expandPi) v.payment_intent = intents.get(s.payment_intent);
  return v;
};

http.createServer(async (req, res) => {
  const url = new URL(req.url, base);
  let raw = "";
  for await (const c of req) raw += c;
  const p = url.pathname;
  const expand = url.searchParams.getAll("expand[]");
  try {
    if (p === "/__state") return send(res, 200, { sessions: [...sessions.values()], intents: [...intents.values()], writes, refunds, d2 });
    if (p === "/d2" && req.method === "POST") { const b = JSON.parse(raw || "{}"); if (b.token !== "d2-token") return send(res, 200, { ok: false, error: "forbidden" }); d2.push(b.event); return send(res, 200, { ok: true }); }
    if (p === "/__bookings" && req.method === "POST") { bookings = JSON.parse(raw); return send(res, 200, { ok: true }); }
    let m = p.match(/^\/__pay\/(cs_\w+)$/);
    if (m) {
      const s = sessions.get(m[1]);
      const pi = { id: id("pi"), object: "payment_intent", status: "succeeded", amount: s.amount_total, metadata: { ...s._pi_meta }, latest_charge: { id: id("ch"), amount_refunded: 0 } };
      intents.set(pi.id, pi);
      Object.assign(s, { status: "complete", payment_status: "paid", payment_intent: pi.id });
      return send(res, 200, { success_url: s.success_url.replace("{CHECKOUT_SESSION_ID}", s.id) });
    }
    // ---- sheet read API
    if (p === "/sheet") {
      if (url.searchParams.get("token") !== "sheet-token") return send(res, 200, { error: "unauthorized" });
      if (url.searchParams.get("part") === "menu") return send(res, 200, { menu: MENU });
      return send(res, 200, { board: [] });
    }
    // ---- inbox API (Lodgify)
    if (p === "/inbox") {
      const b = JSON.parse(raw || "{}");
      if (b.token !== "write-token") return send(res, 200, { ok: false, error: "unauthorized" });
      if (b.action !== "lodgify.get") return send(res, 200, { ok: false, error: "unknown action" });
      if (b.path.startsWith("/v2/reservations/bookings")) {
        const date = new URL("http://x" + b.path).searchParams.get("stayFilterDate");
        return send(res, 200, { ok: true, body: { items: bookings.filter((x) => x.arrival === date) } });
      }
      if (b.path.startsWith("/v2/availability/")) return send(res, 200, { ok: true, body: [{ periods: [] }] });
      return send(res, 200, { ok: false, error: "unknown path" });
    }
    // ---- sheet write API
    if (p === "/write") {
      const b = JSON.parse(raw || "{}");
      if (b.token !== "write-token") return send(res, 200, { ok: false, error: "unauthorized" });
      writes.push({ action: b.action, rows: b.rows });
      return send(res, 200, { ok: true });
    }
    // ---- Stripe
    if (!p.startsWith("/v1/")) return send(res, 404, { error: { message: "unknown " + p } });
    const path = p.slice(3);
    const form = new URLSearchParams(raw);
    if (path === "/checkout/sessions" && req.method === "POST") {
      const b = nest(form);
      const items = list(b.line_items);
      const s = {
        id: id("cs"), object: "checkout.session", status: "open", payment_status: "unpaid",
        amount_total: items.reduce((t, li) => t + Number(li.price_data.unit_amount) * Number(li.quantity), 0),
        created: Math.floor(Date.now() / 1000), success_url: b.success_url, metadata: b.metadata ?? {}, client_reference_id: b.client_reference_id,
        customer_email: b.customer_email ?? null, payment_intent: null, _items: items, _pi_meta: b.payment_intent_data?.metadata ?? {},
      };
      s.url = `${base}/__checkout/${s.id}`;
      sessions.set(s.id, s);
      return send(res, 200, view(s, false));
    }
    if (path === "/checkout/sessions" && req.method === "GET") {
      const data = [...sessions.values()].sort((a, b) => b.created - a.created).map((s) => view(s, expand.includes("data.payment_intent.latest_charge")));
      return send(res, 200, { data, has_more: false });
    }
    m = path.match(/^\/checkout\/sessions\/(cs_\w+)\/line_items$/);
    if (m) {
      const s = sessions.get(m[1]);
      return send(res, 200, { data: s._items.map((li) => ({ description: li.price_data.product_data.name, quantity: Number(li.quantity), price: { unit_amount: Number(li.price_data.unit_amount), product: { metadata: li.price_data.product_data.metadata ?? {} } } })) });
    }
    m = path.match(/^\/checkout\/sessions\/(cs_\w+)$/);
    if (m) return sessions.has(m[1]) ? send(res, 200, view(sessions.get(m[1]), expand.includes("payment_intent"))) : send(res, 404, { error: { message: "no session" } });
    m = path.match(/^\/payment_intents\/(pi_\w+)$/);
    if (m && req.method === "POST") {
      const pi = intents.get(m[1]);
      for (const [k, v] of Object.entries(nest(form).metadata ?? {})) pi.metadata[k] = v;
      return send(res, 200, pi);
    }
    if (path === "/refunds" && req.method === "POST") {
      const key = req.headers["idempotency-key"];
      const dup = refunds.find((r) => r._key && r._key === key);
      if (dup) return send(res, 200, dup);
      const pi = intents.get(form.get("payment_intent"));
      if (!pi) return send(res, 404, { error: { message: "no payment intent" } });
      pi.latest_charge.amount_refunded = pi.amount;
      const r = { id: id("re"), object: "refund", amount: pi.amount, payment_intent: pi.id, status: "succeeded", _key: key };
      refunds.push(r);
      return send(res, 200, r);
    }
    return send(res, 404, { error: { message: `not implemented ${req.method} ${path}` } });
  } catch (e) {
    return send(res, 500, { error: { message: String(e?.message ?? e) } });
  }
}).listen(port, "127.0.0.1", () => console.log("fakes on " + base));
