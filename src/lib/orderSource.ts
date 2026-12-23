// 注文ページの注文を、決済会社（Square・Stripe）をまたいで同じ形で扱う。
// 2026-12-09 社長決定：食事代は Stripe へ移す。移る前後は両方に注文があるので、
// 紐づけ・キャンセル確認は両方を見る（鍵が無い方は読まない）。
import {
  listOrderPageOrders as listSquare,
  isRefunded as isRefundedSquare,
  setOrderMetadata as setSquareMetadata,
  type SquareOrder,
} from "@/lib/square";
import { isStripeOrderId, listStripeOrderPageOrders, setStripeOrderMetadata } from "@/lib/stripe";

export { isPaid } from "@/lib/square";
export type { SquareOrder as PageOrder };

export function providerLabel(o: SquareOrder): "Stripe" | "Square" {
  return isStripeOrderId(o.id) ? "Stripe" : "Square";
}

export async function listOrderPageOrders(days = 120): Promise<SquareOrder[]> {
  const [sq, st] = await Promise.all([
    process.env.SQUARE_ACCESS_TOKEN && process.env.SQUARE_LOCATION_ID ? listSquare(days) : Promise.resolve([] as SquareOrder[]),
    listStripeOrderPageOrders(days),
  ]);
  return [...st, ...sq].sort((a, b) => (b.created_at ?? "").localeCompare(a.created_at ?? ""));
}

export async function setOrderMetadata(o: SquareOrder, extra: Record<string, string>): Promise<void> {
  return isStripeOrderId(o.id) ? setStripeOrderMetadata(o, extra) : setSquareMetadata(o, extra);
}

export async function isRefunded(o: SquareOrder): Promise<boolean> {
  if (isStripeOrderId(o.id)) return (o.refunds ?? []).length > 0;
  return isRefundedSquare(o);
}
