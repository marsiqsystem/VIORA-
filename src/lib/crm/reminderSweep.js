// Abandoned-checkout reminder sweep — the ONE place that turns due leads into
// WhatsApp reminders. Called by BOTH:
//   - the Vercel cron /api/cron/checkout-reminders (every 15 min), and
//   - organic checkout traffic (/api/checkout-lead) via sweepIfDue(), gated by a
//     10-min KV lock — so reminders still go out even if the Vercel cron isn't
//     firing (e.g. plan limits). Idempotent: claimReminder() dedupes per phone
//     per week, so running from two triggers never double-sends.

import * as checkoutLeads from "./checkoutLeads";
import * as notify from "./notify";
import { normalizePhone, toWixImageUrl } from "./wixOrder";

// abandoned_cart_v1's URL button appends this to the base set in WhatsApp Manager
// ("https://www.viorajewel.in/{{1}}") -> /recover/<id>, which rebuilds the cart.
const suffixFor = (id) => (process.env.CHECKOUT_REMINDER_URL_SUFFIX || "recover/{id}").replace("{id}", id);

/** Send one reminder per due lead. Returns { due, sent }. Never throws. */
async function runReminderSweep() {
  let sent = 0;
  const due = await checkoutLeads.dueLeads();

  for (const lead of due) {
    const to = normalizePhone(lead.phone, process.env.DEFAULT_COUNTRY_CODE || "91");
    // One reminder per phone per week; the lead leaves the queue either way.
    if (!to || !(await checkoutLeads.claimReminder(lead.phone))) {
      await checkoutLeads.markDone(lead.id);
      continue;
    }
    try {
      const items = Array.isArray(lead.items) ? lead.items : [];
      const first = items[0] || {};
      const product = items.length > 1 ? `${first.name} (+${items.length - 1} more)` : first.name || "your cart";

      const result = await notify.sendAbandonedCart({
        phone: to,
        name: lead.name || "there",
        product,
        amount: String(Math.round(Number(lead.subtotal) || 0)),
        productImage: toWixImageUrl(first.image),
        cartToken: suffixFor(lead.id),
      });

      if (result.ok && !result.dryRun) {
        sent++;
      } else {
        await checkoutLeads.releaseReminder(lead.phone);
        if (!result.ok) console.error("[reminderSweep] send failed:", result.error || result.data);
      }
    } catch (err) {
      await checkoutLeads.releaseReminder(lead.phone);
      console.error("[reminderSweep] send error:", err);
    }
    await checkoutLeads.markDone(lead.id);
  }

  return { due: due.length, sent };
}

/**
 * Traffic-triggered sweep: runs runReminderSweep() at most once per 10 min
 * (KV lock). Returns null when skipped. Safe to call (via waitUntil) on every
 * checkout so reminders flow on live traffic, independent of the Vercel cron.
 */
async function sweepIfDue() {
  try {
    if (!(await checkoutLeads.acquireSweepLock(600))) return null;
    return await runReminderSweep();
  } catch (e) {
    console.warn("[reminderSweep] sweepIfDue skipped:", e?.message || e);
    return null;
  }
}

export { runReminderSweep, sweepIfDue };
