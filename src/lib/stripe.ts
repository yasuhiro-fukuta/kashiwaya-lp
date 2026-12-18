// Minimal Stripe REST client for the meal order page (/order).
// 2026-12-09 社長決定：食事代は柏屋用の Stripe で受ける（Square から切替）。
// Uses STRIPE_SECRET_KEY (Kashiwaya's own Stripe account — not Beyond Nakasendo's).
// Server-only: never import this from a client component.
//
// 切替は環境変数 PAYMENT_PROVIDER=stripe のときだけ。未設定の間は Square のまま
// （本番を変えずにプレビューで Stripe のテストモードを試せる）。

const BASE = process.env.STRIPE_API_BASE || "https://api.stripe.com/v1";

export function paymentProvider(): "stripe" | "square" {
  return process.env.PAYMENT_PROVIDER === "stripe" ? "stripe" : "square";
}

export type StripeLineItem = {
  name: string;
  quantity: number;
  /** 円（JPY は小数なしの通貨なので、そのままの額） */
  unitAmount: number;
  metadata?: Record<string, string>;
};

export type StripeSession = {
  id: string;
  url?: string | null;
  payment_status?: "paid" | "unpaid" | "no_payment_required";
  status?: "open" | "complete" | "expired" | null;
  amount_total?: number | null;
  currency?: string | null;
  client_reference_id?: string | null;
  payment_intent?: string | null;
  metadata?: Record<string, string>;
  line_items?: { data?: { description?: string; quantity?: number | null; amount_total?: number }[] };
  customer_email?: string | null;
  customer_details?: { email?: string | null } | null;
};

function key(): string {
  const k = process.env.STRIPE_SECRET_KEY;
  if (!k) throw new Error("STRIPE_SECRET_KEY not set");
  return k;
}

/** Stripe は空の metadata 値でキーを消す扱いになる。空は送らない。 */
function clean(m?: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(m ?? {})) {
    const val = v == null ? "" : String(v).slice(0, 500);
    if (val.trim() !== "") out[k.slice(0, 40)] = val;
  }
  return out;
}

async function call<T>(method: "GET" | "POST", path: string, form?: URLSearchParams, idempotencyKey?: string): Promise<T> {
  const res = await fetch(`${BASE}${path}${method === "GET" && form ? `?${form}` : ""}`, {
    method,
    headers: {
      Authorization: `Bearer ${key()}`,
      ...(method === "POST" ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
      ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
    },
    body: method === "POST" ? form?.toString() : undefined,
    cache: "no-store",
  });
  const json = (await res.json().catch(() => ({}))) as T & { error?: { code?: string; message?: string } };
  if (!res.ok) {
    throw new Error(`stripe ${method} ${path} ${res.status} ${json.error?.code ?? ""}: ${json.error?.message ?? ""}`);
  }
  return json;
}

/** Create a hosted checkout page (Stripe Checkout, one-off payment in JPY). */
export async function createCheckoutSession(opts: {
  idempotencyKey: string;
  referenceId: string;
  metadata: Record<string, string>;
  lineItems: StripeLineItem[];
  /** `{CHECKOUT_SESSION_ID}` is replaced by Stripe. */
  successUrl: string;
  cancelUrl: string;
  buyerEmail?: string;
}): Promise<{ url: string; sessionId: string }> {
  const f = new URLSearchParams();
  f.set("mode", "payment");
  f.set("success_url", opts.successUrl);
  f.set("cancel_url", opts.cancelUrl);
  f.set("client_reference_id", opts.referenceId);
  f.set("locale", "en");
  if (opts.buyerEmail) f.set("customer_email", opts.buyerEmail);
  const md = clean(opts.metadata);
  for (const [k, v] of Object.entries(md)) {
    f.set(`metadata[${k}]`, v);
    // 同じ印を PaymentIntent にも付ける（返金・決済一覧から注文をたどれるように）
    f.set(`payment_intent_data[metadata][${k}]`, v);
  }
  opts.lineItems.forEach((li, i) => {
    f.set(`line_items[${i}][quantity]`, String(li.quantity));
    f.set(`line_items[${i}][price_data][currency]`, "jpy");
    f.set(`line_items[${i}][price_data][unit_amount]`, String(li.unitAmount));
    f.set(`line_items[${i}][price_data][product_data][name]`, li.name.slice(0, 250));
    for (const [k, v] of Object.entries(clean(li.metadata))) {
      f.set(`line_items[${i}][price_data][product_data][metadata][${k}]`, v);
    }
  });
  const s = await call<StripeSession>("POST", "/checkout/sessions", f, opts.idempotencyKey);
  if (!s.url) throw new Error("stripe checkout session has no url");
  return { url: s.url, sessionId: s.id };
}

export async function getCheckoutSession(sessionId: string): Promise<StripeSession> {
  const q = new URLSearchParams();
  q.append("expand[]", "line_items");
  return call<StripeSession>("GET", `/checkout/sessions/${encodeURIComponent(sessionId)}`, q);
}

/** True when the session was paid in full. */
export function isSessionPaid(s: { payment_status?: StripeSession["payment_status"] }): boolean {
  return s.payment_status === "paid";
}

// ---------------------------------------------------------------------------
// 紐づけ（/api/order/link）用：Stripe の注文を Square の注文と同じ形で返す。
// 状態（logged＝1/x/c）は Checkout Session ではなく PaymentIntent の metadata に置く
// （Session の metadata は支払い後に書き換えられないため）。

import type { SquareOrder } from "@/lib/square";

type StripePI = {
  id: string;
  metadata?: Record<string, string>;
  latest_charge?: { amount_refunded?: number; refunded?: boolean } | string | null;
};
type StripeListSession = Omit<StripeSession, "payment_intent"> & { created?: number; payment_intent?: StripePI | string | null };
type StripeLineItem2 = {
  description?: string;
  quantity?: number | null;
  amount_total?: number;
  price?: { unit_amount?: number | null; product?: { metadata?: Record<string, string> } | string } | null;
};

/** Stripe の注文（cs_...）かどうか */
export function isStripeOrderId(id: string): boolean {
  return id.startsWith("cs_");
}

async function sessionLineItems(id: string): Promise<SquareOrder["line_items"]> {
  const q = new URLSearchParams();
  q.set("limit", "100");
  q.append("expand[]", "data.price.product");
  const res = await call<{ data?: StripeLineItem2[] }>("GET", `/checkout/sessions/${encodeURIComponent(id)}/line_items`, q);
  return (res.data ?? []).map((li) => {
    const product = typeof li.price?.product === "object" ? li.price?.product : undefined;
    return {
      name: li.description ?? "",
      quantity: String(li.quantity ?? 1),
      base_price_money: { amount: li.price?.unit_amount ?? 0, currency: "JPY" as const },
      metadata: product?.metadata ?? {},
    };
  });
}

function toOrder(s: StripeListSession, lineItems: SquareOrder["line_items"]): SquareOrder {
  const pi = typeof s.payment_intent === "object" && s.payment_intent ? s.payment_intent : null;
  const charge = pi && typeof pi.latest_charge === "object" && pi.latest_charge ? pi.latest_charge : null;
  const paid = isSessionPaid(s);
  const total = s.amount_total ?? 0;
  return {
    id: s.id,
    // logged など紐づけの印は PaymentIntent 側にある
    // お客様のメール（Checkout で入れたもの）。確認メールの宛先に使う（12/18 社長決定）
    metadata: { ...(s.metadata ?? {}), ...(pi?.metadata?.logged ? { logged: pi.metadata.logged } : {}), ...((s.customer_details?.email ?? s.customer_email) ? { email: String(s.customer_details?.email ?? s.customer_email) } : {}) },
    line_items: lineItems,
    tenders: paid && pi ? [{ id: pi.id }] : [],
    total_money: { amount: total, currency: "JPY" },
    net_amount_due_money: { amount: paid ? 0 : total, currency: "JPY" },
    created_at: s.created ? new Date(s.created * 1000).toISOString() : undefined,
    refunds: (charge?.amount_refunded ?? 0) > 0 ? [{ id: "stripe-refund" }] : [],
    state: s.status ?? undefined,
  };
}

/** 注文ページで作った Stripe の注文（直近 days 日）。新しい順。支払い済みだけ明細を読む */
export async function listStripeOrderPageOrders(days = 120): Promise<SquareOrder[]> {
  if (!process.env.STRIPE_SECRET_KEY) return [];
  const since = Math.floor((Date.now() - days * 86400_000) / 1000);
  const out: SquareOrder[] = [];
  let startingAfter: string | undefined;
  for (let page = 0; page < 10; page++) {
    const q = new URLSearchParams();
    q.set("limit", "100");
    q.set("created[gte]", String(since));
    q.append("expand[]", "data.payment_intent.latest_charge");
    if (startingAfter) q.set("starting_after", startingAfter);
    const res = await call<{ data?: StripeListSession[]; has_more?: boolean }>("GET", "/checkout/sessions", q);
    const data = res.data ?? [];
    for (const s of data) {
      if (s.metadata?.src !== "kashiwaya-order") continue;
      out.push(toOrder(s, isSessionPaid(s) ? await sessionLineItems(s.id) : []));
    }
    if (!res.has_more || data.length === 0) break;
    startingAfter = data[data.length - 1].id;
  }
  return out;
}

/** 紐づけの印を PaymentIntent の metadata に書く */
export async function setStripeOrderMetadata(order: SquareOrder, extra: Record<string, string>): Promise<void> {
  const piId = order.tenders?.[0]?.id;
  if (!piId) throw new Error(`stripe order ${order.id} has no payment intent`);
  const f = new URLSearchParams();
  for (const [k, v] of Object.entries(clean(extra))) f.set(`metadata[${k}]`, v);
  await call("POST", `/payment_intents/${encodeURIComponent(piId)}`, f);
}

/** 宿泊キャンセル（規定内）に伴う食事代の全額返金。同じ注文は1回だけ（Idempotency-Key）。
 *  2026-12-09 社長決定②：仕組みが検知し、ポリシー内なら食事代も自動返金（人もAIも操作しない）。 */
export async function refundStripeOrder(order: SquareOrder, reason: string): Promise<{ id: string; amount: number }> {
  const piId = order.tenders?.[0]?.id;
  if (!piId) throw new Error(`stripe order ${order.id} has no payment intent`);
  const f = new URLSearchParams();
  f.set("payment_intent", piId);
  f.set("reason", "requested_by_customer");
  f.set("metadata[why]", reason.slice(0, 450));
  const r = await call<{ id: string; amount?: number }>("POST", "/refunds", f, `meal-cancel-${piId}`);
  return { id: r.id, amount: r.amount ?? order.total_money?.amount ?? 0 };
}
