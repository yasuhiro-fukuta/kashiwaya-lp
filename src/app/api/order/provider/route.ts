// GET → どの決済会社で受けているか（鍵の値は出さない）。
// 2026-12-09：プレビューで Stripe のテスト鍵が効いているかを確かめるため。
// keyMode は鍵の頭（sk_test_ / sk_live_ / rk_...）から判定するだけ。
import { listStripeOrderPageOrders, paymentProvider } from "@/lib/stripe";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const k = process.env.STRIPE_SECRET_KEY ?? "";
  const keyMode = !k ? "none" : k.includes("_test_") ? "test" : k.includes("_live_") ? "live" : "unknown";
  // ?check=1：Stripe の注文一覧が読めるかだけ確かめる（件数と状態の数だけ。名前などは出さない）
  let stripeOrders: Record<string, number> | string | undefined;
  if (new URL(req.url).searchParams.get("check") === "1" && k) {
    try {
      const list = await listStripeOrderPageOrders(30);
      stripeOrders = { total: list.length };
      for (const o of list) {
        const key = `${o.state ?? "?"}/${(o.tenders?.length ?? 0) > 0 ? "paid" : "unpaid"}/${o.metadata?.logged ? "logged" + o.metadata.logged : "notlogged"}`;
        stripeOrders[key] = (stripeOrders[key] ?? 0) + 1;
      }
    } catch (err) {
      stripeOrders = err instanceof Error ? err.message.slice(0, 200) : "error";
    }
  }
  return Response.json({
    stripeOrders,
    provider: paymentProvider(),
    stripeKey: keyMode,
    sheetWrite: !!(process.env.SHEET_WRITE_URL && process.env.SHEET_WRITE_TOKEN),
  });
}
