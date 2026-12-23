import type { Metadata } from "next";
import Link from "next/link";
import { ArrowRight, UtensilsCrossed } from "lucide-react";
import { SiteNav, SiteFooter } from "@/components/SiteChrome";
import { MARUSHO_SITE_URL } from "@/lib/site";

// Booking.com のメッセージは marusho.vercel.app へのリンクを止めるため、
// ゲストへの案内では柏屋のドメインのこのページを使う（2026-12-23）。
export const metadata: Metadata = {
  title: "Dinner & breakfast delivery — Marusho",
  description:
    "Whole-house dates at Kashiwaya: dinner and breakfast delivered by Marusho, a local food delivery service.",
  alternates: { canonical: "/alternative" },
};

export default function AlternativePage() {
  return (
    <>
      <SiteNav lang="en" solid />

      <div className="page-head">
        <div className="section-head">
          <span className="eyebrow-dark">Dining</span>
          <h2>
            Dinner &amp; breakfast, <em>delivered.</em>
          </h2>
        </div>
      </div>

      <section className="food-option" id="marusho">
        <div className="meal-order">
          <div className="meal-order-head">
            <UtensilsCrossed size={22} className="meal-icon" />
            <h3>Whole-house dates &mdash; dinner &amp; breakfast, delivered</h3>
            <p>
              The whole-house rental is unmanned, so Kashiwaya&apos;s own
              meals aren&apos;t served on those dates. Instead we recommend{" "}
              <strong>Marusho</strong>, a local food delivery service that
              brings dinner and breakfast straight to Kashiwaya.
            </p>
          </div>
          <a
            href={MARUSHO_SITE_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="meal-cta"
          >
            Open the Marusho order page <ArrowRight size={16} />
          </a>
          <ul className="meal-note">
            <li>
              Pick your dishes on the order page (photo menu &mdash; dinner
              sets ¥1,500–¥3,500 with vegetarian/vegan options, breakfast
              set ¥1,500, drinks), set the quantities, fill in the date,
              delivery time and your name &mdash; it then opens WhatsApp
              with the order message already written. Just press send.
            </li>
            <li>
              Payment is made locally to Marusho (credit cards accepted,
              5% card fee). Please order in advance where possible.
            </li>
            <li>
              More about meals at Kashiwaya:{" "}
              <Link href="/dining">Dining</Link>
            </li>
          </ul>
        </div>
      </section>

      <SiteFooter lang="en" />
    </>
  );
}
