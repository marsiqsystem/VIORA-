// Admin: send the abandoned-cart reminder (abandoned_cart_v1) on demand —
//   (1) to ONE number as a template-health test, and
//   (2) to a specific list of phones that abandoned checkout but are now past
//       the cron's 1–24h window, so the automated reminder can't reach them.
//
//   POST /api/admin/send-abandoned   (x-inbox-key: INBOX_SECRET)
//   { "test": { "to": "91XXXXXXXXXX", "name": "Mars", "product": "Royal Heartfall", "amount": "574" } }
//   { "phones": ["9307437861", ...], "confirm": true, "dryRun": false }
//
// For each phone we look up the saved checkout lead (name, cart, subtotal, and
// the /recover/<id> link that rebuilds the cart). If a lead is found the message
// is fully personalized; if not, a generic nudge is sent (link -> /cart). The
// blast requires confirm:true so it can't fire by accident. dryRun reports what
// WOULD send without sending. Protected by INBOX_SECRET — fail closed.

import { NextRequest, NextResponse } from "next/server";
import * as checkoutLeads from "@/lib/crm/checkoutLeads";
import * as notify from "@/lib/crm/notify";
import { normalizePhone, toWixImageUrl } from "@/lib/crm/wixOrder";
import { authOk, authConfigured, keyFromRequest } from "@/lib/crm/inbox-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

function buildFromLead(lead: any) {
  const items: any[] = Array.isArray(lead?.items) ? lead.items : [];
  const first = items[0] || {};
  const product =
    items.length > 1 ? `${first.name} (+${items.length - 1} more)` : first.name || "your cart";
  return {
    name: lead?.name || "there",
    product,
    amount: String(Math.round(Number(lead?.subtotal) || 0)),
    productImage: toWixImageUrl(first.image),
    cartToken: `recover/${lead.id}`, // URL button -> /recover/<id> (rebuilds the cart)
  };
}

async function sendOne(rawPhone: string, override: any, dryRun: boolean) {
  const digits = String(rawPhone || "").replace(/\D/g, "");
  const lookup = digits.slice(-10); // leads are keyed by the 10-digit number
  const to = normalizePhone(rawPhone, process.env.DEFAULT_COUNTRY_CODE || "91");
  if (!to || lookup.length < 10) return { phone: rawPhone, sent: false, reason: "bad phone" };

  const lead = await checkoutLeads.getLeadByPhone(lookup);
  const base = lead
    ? buildFromLead(lead)
    : {
        name: override?.name || "there",
        product: override?.product || "your Viora cart",
        amount: override?.amount ? String(override.amount) : "",
        productImage: undefined,
        cartToken: "cart", // no saved cart to restore -> open /cart
      };

  const payload = { phone: to, ...base, ...(override?.name ? { name: override.name } : {}) };
  if (dryRun) {
    return { phone: to, sent: false, dryRun: true, leadFound: !!lead, would: payload };
  }
  const res: any = await notify.sendAbandonedCart(payload);
  if (res?.ok && !res?.dryRun) {
    return { phone: to, sent: true, leadFound: !!lead, name: base.name, product: base.product };
  }
  return {
    phone: to,
    sent: false,
    leadFound: !!lead,
    reason: res?.dryRun ? "dry-run (notify disabled)" : res?.error || res?.data?.error?.message || "send failed",
    raw: res?.data?.error || undefined,
  };
}

export async function POST(req: NextRequest) {
  let body: any = {};
  try {
    body = await req.json();
  } catch {
    /* empty */
  }

  if (!authConfigured()) {
    return NextResponse.json({ ok: false, error: "INBOX_SECRET not configured." }, { status: 503 });
  }
  if (!authOk(body?.key ?? keyFromRequest(req))) {
    return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  }

  const dryRun = body?.dryRun === true;

  // (1) Single health test — always allowed, sends one message to `to`.
  if (body?.test?.to) {
    const t = body.test;
    const result = await sendOne(String(t.to), { name: t.name, product: t.product, amount: t.amount }, dryRun);
    return NextResponse.json({ ok: true, mode: "test", result });
  }

  // (2) Blast to a list — requires confirm:true (unless dryRun).
  const phones: string[] = Array.isArray(body?.phones) ? body.phones : [];
  if (!phones.length) {
    return NextResponse.json({ ok: false, error: "Provide test.to, or phones[] + confirm:true." }, { status: 400 });
  }
  if (!dryRun && body?.confirm !== true) {
    return NextResponse.json({ ok: false, error: "Set confirm:true to actually send to the phones list (or dryRun:true to preview)." }, { status: 400 });
  }

  const results: any[] = [];
  for (const p of phones) {
    results.push(await sendOne(String(p), body?.override || {}, dryRun));
  }
  const sent = results.filter((r) => r.sent).length;
  return NextResponse.json({ ok: true, mode: dryRun ? "dryRun" : "send", sent, total: phones.length, results });
}
