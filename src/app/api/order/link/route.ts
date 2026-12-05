// POST {token} → link paid meal orders to their bookings and write them to the
// sheet. Called by 定時チェック (6・12・18時). token = the sheet write API's
// 合言葉 (SHEET_WRITE_TOKEN), so no new secret is needed.
// GET from Vercel Cron (vercel.json, 3×/day just before 定時チェック) does the
// same linking on the server side. Added 2026-12-05: the scheduled task's POST
// from the cloud is sometimes stopped by the Vercel Security Checkpoint (403)
// in the evening, while Vercel's own Cron Jobs are treated as internal
// requests and are not challenged. Auth is the same as /api/payments/sync's
// cron: Authorization: Bearer CRON_SECRET when CRON_SECRET is set, otherwise
// the vercel-cron user agent. Linking is idempotent (already linked orders are
// skipped), so a cron run before the task's POST is harmless.
import { linkPendingOrders, markCancelHandled } from "@/lib/orderLink";
import { same } from "@/lib/squarePayments";

export const runtime = "nodejs";
export const maxDuration = 60;

export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as { token?: string; markCancelHandled?: string };
  const secret = process.env.SHEET_WRITE_TOKEN ?? "";
  if (!secret || !same(String(body.token ?? ""), secret)) {
    return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }
  try {
    if (body.markCancelHandled) {
      await markCancelHandled(String(body.markCancelHandled));
      return Response.json({ ok: true, marked: body.markCancelHandled });
    }
    const report = await linkPendingOrders();
    return Response.json({ ok: true, ...report });
  } catch (err) {
    console.error("order/link:", err);
    return Response.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}

export async function GET(req: Request) {
  const cron = process.env.CRON_SECRET;
  const auth = req.headers.get("authorization") ?? "";
  const ua = req.headers.get("user-agent") ?? "";
  const ok = cron ? same(auth, `Bearer ${cron}`) : /vercel-cron/i.test(ua);
  if (!ok) return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
  try {
    const report = await linkPendingOrders();
    console.log("order/link cron:", JSON.stringify({
      linked: report.linked.length, unmatched: report.unmatched.length,
      problems: report.problems.length, cancelled: report.cancelled.length,
    }));
    return Response.json({ ok: true, ...report });
  } catch (err) {
    console.error("order/link cron:", err);
    return Response.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}
