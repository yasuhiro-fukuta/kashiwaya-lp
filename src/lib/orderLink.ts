// Link paid orders from the meal order page (/order) to their booking, then
// write them to the sheet (「DMからの食事注文」+ CleaningOverride "(paid)").
// 2026-11-06 社長決定：注文ページでは予約を照合しない。定時チェック（6・12・18時）が
// POST /api/order/link を呼び、ここで Booking 予約番号 → Lodgify の予約に紐づける。
// 紐づかない注文・一棟貸しの夕食などは書かずに返し、定時チェックが社長に聞く。

import { fetchLodgifyArrivals, findStay, findStayInLodgify, nameMatches, ROOM_TYPES, type LodgifyBooking, type Stay } from "@/lib/stay";
import { listOrderPageOrders, isPaid, isRefunded, setOrderMetadata, providerLabel, type PageOrder as SquareOrder } from "@/lib/orderSource";
import { appendDmOrders, appendOverrides, type DmOrderRow, type OverrideRow } from "@/lib/sheetWrite";
import { addDays, todayJst } from "@/lib/mealOrder";
import { isStripeOrderId, refundStripeOrder } from "@/lib/stripe";
import { sendD2, type D2MealEvent } from "@/lib/d2";

/** 注文の明細を新ドルフィンの「食事」に1行ずつ送る（夕食は夕番、朝食は朝番の手配になる） */
async function mealToD2(o: SquareOrder, kind: D2MealEvent["kind"], extra: { guest?: string; room?: string; refunded?: boolean; note?: string } = {}) {
  const md = o.metadata ?? {};
  const pid = o.tenders?.[0]?.id ?? o.id;
  const lines = (o.line_items ?? []).filter((li) => li.metadata?.date);
  const order = {
    id: o.id,
    total: o.total_money?.amount ?? 0,
    lines: lines.map((li) => ({
      date: li.metadata!.date,
      kind: (li.metadata!.kind === "breakfast" ? "breakfast" : "dinner") as "dinner" | "breakfast",
      name: li.name ?? "",
      qty: Number(li.quantity) || 1,
      amount: (li.base_price_money?.amount ?? 0) * (Number(li.quantity) || 1),
    })),
  };
  for (let i = 0; i < lines.length; i++) {
    const li = lines[i];
    const m = li.metadata!;
    const amount = (li.base_price_money?.amount ?? 0) * (Number(li.quantity) || 1);
    await sendD2({
      source: "SITE_MEAL",
      kind,
      ref: `${o.id}:${i + 1}`,
      item: m.kind === "breakfast" ? "MEAL_BREAKFAST" : "MEAL_DINNER",
      name: extra.guest ?? md.guest ?? md.lastName ?? "",
      start_date: m.date,
      people: Number(m.persons) || undefined,
      amount,
      start_place: m.room === "1F" || m.room === "2F" ? `柏屋${m.room}` : extra.room ? `柏屋${extra.room}` : "柏屋",
      stay_ref: md.booking ?? "",
      note: `${li.name} ×${li.quantity}` + (extra.note ? ` / ${extra.note}` : ""),
      payment: { id: `${pid}#${i + 1}`, amount, ...(extra.refunded ? { refunded: amount } : {}) },
      // 12/23 受入A03：メールは全行に付ける（朝食の行だけ顧客のメールが空になり、同じ人が2行できた）。確認メールの元（order）は1行目だけ
      ...(md.email ? { email: md.email } : {}),
      ...(kind === "paid" && i === 0 && md.email ? { order } : {}),
    });
  }
}

export type LinkReport = {
  linked: { orderId: string; guest: string; room: string; booking: string; items: string[] }[];
  unmatched: { orderId: string; booking: string; lastName: string; arrival: string; createdAt: string; total: number; items: string[] }[];
  problems: { orderId: string; booking: string; guest: string; reason: string; total: number; items: string[] }[];
  /** 紐づけ済みの注文で、宿泊がキャンセルされたもの（食事も宿泊と同じ条件で取消・返金。2026-11-06 社長決定） */
  cancelled: {
    orderId: string; booking: string; guest: string; arrival: string; total: number; items: string[];
    lodgifyStatus: string; daysBeforeArrival: number | null; policy: string;
    /** true＝取消行（DMからの食事注文）と CleaningOverride の打ち消し行を書き終えた */
    cleared: boolean;
    /** auto＝規定内で自動返金した／none＝規定外で返金しない（自動で決着）／manual＝社長の判断待ち（Square の注文など） */
    refund: "auto" | "none" | "manual";
  }[];
  skipped: number;
  /** 直近3日の、支払いが確認できない注文（状態の確認用） */
  unpaidRecent?: { orderId: string; state?: string; tenders: number; due?: number; total?: number; createdAt?: string; booking?: string; lastName?: string }[];
};

/** 食事のキャンセル規定＝宿泊と同じ：到着7日前までのキャンセルは全額返金、それ以降は返金なし */
export const MEAL_FREE_CANCEL_DAYS = 7;

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400_000);
}

function items(o: SquareOrder): string[] {
  return (o.line_items ?? []).map((li) => `${li.name} ×${li.quantity}`);
}

function roomOn(stay: Stay, date: string): "1F" | "2F" | null {
  const n = stay.nights.find((x) => x.date === date);
  return n && (n.room === "1F" || n.room === "2F") ? n.room : null;
}

async function locate(o: SquareOrder): Promise<Stay | null> {
  const md = o.metadata ?? {};
  const arrival = md.arrival ?? "";
  const booking = md.booking ?? "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(arrival)) return null;
  // Booking number first (exact), then last name + check-in date.
  const byBooking = await findStayInLodgify("", arrival, booking).catch(() => null);
  if (byBooking) return byBooking;
  return findStay(md.lastName ?? md.guest ?? "", arrival, booking).catch(() => null);
}

/**
 * metadata.logged: "1" = linked and written to the sheet, "c" = linked and the
 * owner decided on its cancellation (no more reports). Older orders may carry
 * cancelHandled="1" instead. Square allows at most 10 metadata entries and the
 * checkout writes 9, so linking must add only one key (2026-11-07).
 */
// logged: "1" = linked, "x" = linked and its cancellation rows written (still
// reported until refunded or handled), "c" = owner handled (no more reports).
function isLinked(o: SquareOrder): boolean {
  return o.metadata?.logged === "1" || o.metadata?.logged === "x" || o.metadata?.logged === "c";
}
function isCancelCleared(o: SquareOrder): boolean {
  return o.metadata?.logged === "x" || o.metadata?.logged === "c";
}
function isCancelHandled(o: SquareOrder): boolean {
  return o.metadata?.logged === "c" || o.metadata?.cancelHandled === "1";
}

/**
 * Orders whose sheet rows were already written before marking them as logged
 * failed (Square metadata limit, 2026-11-07). Only mark them; don't append again.
 */
const ALREADY_IN_SHEET = new Set<string>(["aSCglcPwLZGgGC4tJ5w3xWkYaXPZY"]);

/**
 * opts.onlyId：その注文1件だけを紐づける（支払い完了ページから、払った直後に呼ぶ。
 * 2026-12-09 ドルフィン：AIのタスクを待たずに結びつける）。キャンセル確認はしない。
 */
export async function linkPendingOrders(opts: { onlyId?: string } = {}): Promise<LinkReport> {
  const report: LinkReport = { linked: [], unmatched: [], problems: [], cancelled: [], skipped: 0 };
  const all = await listOrderPageOrders();
  const pending = all.filter((o) => isPaid(o) && !isLinked(o) && (!opts.onlyId || o.id === opts.onlyId));
  report.skipped = all.length - pending.length;
  const since = Date.now() - 3 * 86400_000;
  report.unpaidRecent = all
    .filter((o) => !isPaid(o) && Date.parse(o.created_at ?? "") > since)
    .map((o) => ({
      orderId: o.id, state: (o as { state?: string }).state, tenders: o.tenders?.length ?? 0,
      due: o.net_amount_due_money?.amount, total: o.total_money?.amount, createdAt: o.created_at,
      booking: o.metadata?.booking, lastName: o.metadata?.lastName,
    }));

  for (const o of pending) {
    const md = o.metadata ?? {};
    const total = o.total_money?.amount ?? 0;
    const booking = md.booking ?? "";
    if ((o.refunds ?? []).length > 0) {
      report.problems.push({ orderId: o.id, booking, guest: md.lastName ?? "", reason: "返金あり（シートには書いていません）", total, items: items(o) });
      continue;
    }
    const stay = await locate(o);
    if (!stay) {
      report.unmatched.push({
        orderId: o.id, booking, lastName: md.lastName ?? "", arrival: md.arrival ?? "",
        createdAt: o.created_at ?? "", total, items: items(o),
      });
      // 支払いは本物なので、照合できなくても新ドルフィンには知らせる（何度送っても1件）。部屋はお客様が選んだ階
      if (isPaid(o)) await mealToD2(o, "paid", { note: "宿の予約と照合できていない（社長の確認待ち）" }).catch(() => null);
      continue;
    }
    const lines = (o.line_items ?? []).filter((li) => li.metadata?.date && li.metadata?.item);
    const outside = lines.filter((li) => !roomOn(stay, li.metadata!.date));
    const houseDinner = stay.nights.some((n) => n.wholeHouse) && lines.some((li) => li.metadata!.kind === "dinner");
    if (outside.length || houseDinner) {
      report.problems.push({
        orderId: o.id, booking, guest: stay.guestName, total, items: items(o),
        reason: houseDinner
          ? "一棟貸しの予約に夕食の注文（一棟貸しは夕食なし）"
          : `宿泊日にない日の注文：${outside.map((li) => li.metadata!.date).join(", ")}`,
      });
      if (isPaid(o)) await mealToD2(o, "paid", { guest: stay.guestName, room: stay.room, note: houseDinner ? "一棟貸しに夕食の注文（社長の確認待ち）" : "宿泊日にない日の注文（社長の確認待ち）" }).catch(() => null);
      continue;
    }

    const rows: DmOrderRow[] = lines.map((li) => {
      const m = li.metadata!;
      const isDinner = m.kind === "dinner";
      return {
        date: m.date,
        room: roomOn(stay, m.date)!,
        guest: stay.guestName,
        item: m.item,
        persons: Number(m.persons) || 1,
        time: isDinner ? md.time ?? "" : "",
        channel: "Booking",
        dmDate: todayJst(),
        status: "有効",
        memo: [
          `注文ページ（${providerLabel(o)}支払済・自動で予約に紐づけ）`,
          `${li.name} ×${li.quantity}`,
          isDinner && md.rice ? `ご飯:${md.rice}` : "",
          `Booking予約番号:${booking || "?"}`,
          `${providerLabel(o)}注文:${o.id}`,
        ].filter(Boolean).join(" / "),
      };
    });

    // One CleaningOverride row per night+room carrying EVERY paid item of that
    // night (the batch keys overrides by night+room and the last row wins), so
    // include this guest's earlier linked orders for the same nights.
    const nightsHere = new Set(rows.map((r) => `${r.date}|${r.room}`));
    const earlier = all.filter(
      (x) =>
        x.id !== o.id && isPaid(x) && isLinked(x) && !(x.refunds ?? []).length &&
        ((!!booking && x.metadata?.booking === booking) || x.metadata?.guest === stay.guestName),
    );
    const byNight = new Map<string, OverrideRow>();
    for (const x of [o, ...earlier]) {
      for (const li of x.line_items ?? []) {
        const m = li.metadata;
        if (!m?.date || !m?.label) continue;
        const room = m.room === "1F" || m.room === "2F" ? m.room : roomOn(stay, m.date);
        if (!room) continue;
        const k = `${m.date}|${room}`;
        if (!nightsHere.has(k)) continue;
        const part = `(paid) ${m.label}(${Number(m.persons) || 1}人前)`;
        const cur = byNight.get(k);
        if (cur) {
          cur.meal += `, ${part}`;
          if (!cur.memo!.includes(x.id)) cur.memo += ` ${x.id}`;
        } else {
          byNight.set(k, { date: m.date, room, meal: part, memo: `注文ページ ${providerLabel(x)}支払済 ${x.id}` });
        }
      }
    }

    try {
      if (!ALREADY_IN_SHEET.has(o.id)) {
        await appendDmOrders(rows);
        await appendOverrides([...byNight.values()]);
      }
      // Only one new key: checkout already writes 9 and Square allows 10.
      // (Stripe: written to the PaymentIntent, see orderSource.ts)
      await setOrderMetadata(o, { logged: "1" });
      await mealToD2(o, "paid", { guest: stay.guestName, room: stay.room });
      report.linked.push({ orderId: o.id, guest: stay.guestName, room: stay.room, booking, items: items(o) });
    } catch (err) {
      report.problems.push({
        orderId: o.id, booking, guest: stay.guestName, total, items: items(o),
        reason: `シートへの書き込みに失敗：${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }
  if (!opts.onlyId) await findCancelled(all, report);
  return report;
}

/**
 * 紐づけ済み・未返金・これから到着の注文について、Lodgify の予約がキャンセルに
 * なっていないか確かめる。見つけたら report.cancelled に入れる（返金は社長が
 * Square で行う。Claude は返金しない）。社長が「返金しない」と決めた注文は
 * metadata.cancelHandled=1 で以後出さない（markCancelHandled）。
 */
async function findCancelled(all: SquareOrder[], report: LinkReport) {
  const today = todayJst();
  const watch = all.filter(
    (o) => isPaid(o) && isLinked(o) && !isCancelHandled(o) && !(o.refunds ?? []).length,
  );
  const cache = new Map<string, LodgifyBooking[]>();
  for (const o of watch) {
    // Refunded from the Square dashboard (order.refunds stays empty): no longer
    // waiting for a refund, so stop reporting it.
    if (await isRefunded(o)) continue;
    const md = o.metadata ?? {};
    // Arrival: new orders carry it; older ones only have line dates.
    const dates = (o.line_items ?? []).map((li) => li.metadata?.date).filter((d): d is string => !!d).sort();
    const arrival = md.arrival || dates[0] || "";
    if (!arrival || (dates[dates.length - 1] ?? arrival) < today) continue;
    let items = cache.get(arrival);
    if (!items) {
      items = await fetchLodgifyArrivals(arrival).catch(() => [] as LodgifyBooking[]);
      cache.set(arrival, items);
    }
    const bookingNo = String(md.booking ?? "").replace(/[^0-9A-Za-z]/g, "");
    const mine = items.filter(
      (b) =>
        (bookingNo.length >= 6 && String(b.source_text ?? "").split("|")[0].replace(/[^0-9A-Za-z]/g, "") === bookingNo) ||
        nameMatches(String(b.guest?.name ?? ""), md.guest ?? md.lastName ?? ""),
    );
    if (mine.length === 0 || mine.some((b) => b.status === "Booked")) continue;
    const st = mine[0].status;
    const days = daysBetween(today, arrival);
    // Write the cancellation into the sheets once (2026-11-08): a 取消 row per
    // line in「DMからの食事注文」, and an empty-meal CleaningOverride row per
    // night+room so the stale "(paid)" line can't attach to whoever books that
    // night next (applyOverride takes the last row per night+room).
    let cleared = isCancelCleared(o);
    if (!cleared) {
      try {
        const kinds = mine.flatMap((b) => (b.rooms ?? []).map((r) => ROOM_TYPES[r.room_type_id])).filter(Boolean);
        const rooms: ("1F" | "2F")[] = kinds.includes("HOUSE") ? ["1F", "2F"]
          : (["1F", "2F"] as const).filter((r) => kinds.includes(r));
        const guest = md.guest ?? md.lastName ?? "";
        const lines = (o.line_items ?? []).filter((li) => li.metadata?.date && li.metadata?.item);
        const dm: DmOrderRow[] = lines.map((li) => ({
          date: li.metadata!.date, room: rooms[0] ?? "1F", guest, item: li.metadata!.item,
          persons: Number(li.metadata!.persons) || 1, time: "", channel: "Booking", dmDate: today, status: "取消",
          memo: `宿泊キャンセル（Lodgify ${st}）に伴う自動取消 / ${li.name} ×${li.quantity} / Booking予約番号:${md.booking ?? "?"} / ${providerLabel(o)}注文:${o.id}`,
        }));
        const nights = new Set(lines.map((li) => li.metadata!.date));
        const ovr: OverrideRow[] = [];
        for (const d of nights) for (const r of rooms) ovr.push({ date: d, room: r, meal: "", memo: `宿泊キャンセルで食事取消 ${o.id}` });
        if (dm.length) await appendDmOrders(dm);
        if (ovr.length) await appendOverrides(ovr);
        await setOrderMetadata(o, { logged: "x" });
        cleared = true;
      } catch (err) {
        console.error("order/link: cancel cleanup", o.id, err);
      }
    }
    // 2026-12-09 社長決定②：規定内（到着7日前まで）なら食事代も仕組みが自動で全額返金。規定外は返金しない。
    // 検知は1日3回なので、検知の時点で到着まで7日以上あれば、キャンセルは規定内（確実）。
    // 7日を切ってから検知したものは規定外として返金しない（境目の日だけ、キャンセル時刻が8時間ほどずれうる）。
    // Stripe の注文だけ自動（Square の注文は今まで通り社長に報告）。
    let refund: "auto" | "none" | "manual" = "manual";
    if (cleared && isStripeOrderId(o.id) && !isCancelHandled(o)) {
      try {
        if (days >= MEAL_FREE_CANCEL_DAYS) {
          await refundStripeOrder(o, `宿泊キャンセル（Lodgify ${st}・到着${days}日前に検知）規定内の自動返金`);
          await mealToD2(o, "refunded", { refunded: true });
          refund = "auto";
        } else {
          await mealToD2(o, "cancelled");
          refund = "none";
        }
        await setOrderMetadata(o, { logged: "c" });
      } catch (err) {
        console.error("order/link: auto refund", o.id, err);
      }
    }
    report.cancelled.push({
      refund,
      cleared,
      orderId: o.id, booking: md.booking ?? "", guest: md.guest ?? md.lastName ?? "", arrival,
      total: o.total_money?.amount ?? 0, items: (o.line_items ?? []).map((li) => `${li.name} ×${li.quantity}`),
      lodgifyStatus: st, daysBeforeArrival: days,
      policy: days >= MEAL_FREE_CANCEL_DAYS
        ? `到着${days}日前のキャンセルを検知：規定（${MEAL_FREE_CANCEL_DAYS}日前まで）内なので全額返金の対象。ただし実際のキャンセル日は Lodgify で確認`
        : `到着${days}日前に検知：キャンセルが${addDays(arrival, -MEAL_FREE_CANCEL_DAYS)}より前なら全額返金、それ以降なら返金なし（Lodgify のキャンセル日で判断）`,
    });
  }
}

/** 社長が「返金しない／返金済み」と決めたキャンセル注文を、以後の報告から外す */
export async function markCancelHandled(orderId: string): Promise<void> {
  const all = await listOrderPageOrders();
  const o = all.find((x) => x.id === orderId);
  if (!o) throw new Error("order not found");
  // Overwrite `logged` instead of adding a key (Square metadata limit is 10).
  await setOrderMetadata(o, { logged: "c" });
}
