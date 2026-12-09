// Minimal Stripe REST client for the meal order page (/order).
// 2026-12-09 社長決定：食事代は柏屋用の Stripe で受ける（Square から切替）。
// Uses STRIPE_SECRET_KEY (Kashiwaya's own Stripe account — not Beyond Nakasendo's).
// Server-only: never import this from a client component.
//
// 切替は環境変数 PAYMENT_PROVIDER=stripe のときだけ。未設定の間は Square のまま
// （本番を変えずにプレビューで Stripe のテストモードを試せる）。

const BASE = "https://api.stripe.com/v1";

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
export function isSessionPaid(s: StripeSession): boolean {
  return s.payment_status === "paid";
}
