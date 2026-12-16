// 新ドルフィン（テスト環境の GAS）へ「起きたこと」を送る。D2_URL・D2_API_TOKEN が無ければ何もしない。
// 送れなくても注文・紐づけ・返金は止めない（8秒で諦める）。Server only.

export type D2MealEvent = {
  source: "SITE_MEAL";
  kind: "paid" | "cancelled" | "refunded";
  ref: string;
  item: "MEAL_DINNER" | "MEAL_BREAKFAST";
  name?: string;
  start_date: string;
  people?: number;
  amount?: number;
  start_place?: string;
  stay_ref?: string;
  note?: string;
  payment?: { id: string; amount?: number; refunded?: number };
};

export async function sendD2(event: D2MealEvent): Promise<boolean> {
  const url = process.env.D2_URL;
  const token = process.env.D2_API_TOKEN;
  if (!url || !token) return false;
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 8000);
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token, op: "event", event }), redirect: "follow", signal: ctl.signal, cache: "no-store" });
    clearTimeout(timer);
    const j = (await res.json().catch(() => null)) as { ok?: boolean } | null;
    return !!j?.ok;
  } catch {
    return false;
  }
}
