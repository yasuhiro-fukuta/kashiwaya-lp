// GET → どの決済会社で受けているか（鍵の値は出さない）。
// 2026-12-09：プレビューで Stripe のテスト鍵が効いているかを確かめるため。
// keyMode は鍵の頭（sk_test_ / sk_live_ / rk_...）から判定するだけ。
import { paymentProvider } from "@/lib/stripe";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const k = process.env.STRIPE_SECRET_KEY ?? "";
  const keyMode = !k ? "none" : k.includes("_test_") ? "test" : k.includes("_live_") ? "live" : "unknown";
  return Response.json({
    provider: paymentProvider(),
    stripeKey: keyMode,
    sheetWrite: !!(process.env.SHEET_WRITE_URL && process.env.SHEET_WRITE_TOKEN),
  });
}
