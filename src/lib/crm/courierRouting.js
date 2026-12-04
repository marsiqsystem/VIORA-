// COURIER AUTO-ROUTING — picks which rail an order is created on.
//
// Owner's rule (2026-12-01, now that Viora owns a DTDC franchise):
//   DTDC first (ship DTDC-serviceable pincodes directly through the franchise —
//   fewer middlemen, fewer fake-attempt RTOs), else Velocity, else iThink.
//
// DTDC is only chosen when the destination pincode is in the franchise's
// serviceable list (dtdc-serviceable-pincodes.json). While that list is empty the
// cascade safely resolves to Velocity, so enabling auto-routing changes nothing
// until the real coverage data is dropped in.

import dtdcData from "./dtdc-serviceable-pincodes.json";

const PINS = new Set((dtdcData?.pincodes || []).map((p) => String(p).replace(/\D/g, "").slice(0, 6)).filter((p) => p.length === 6));
const PREFIXES = (dtdcData?.prefixes || []).map((p) => String(p).replace(/\D/g, "")).filter(Boolean);

/** Does the DTDC franchise serve this pincode? (exact list or a prefix range) */
export function isDtdcServiceable(pincode) {
  const pin = String(pincode || "").replace(/\D/g, "").slice(0, 6);
  if (pin.length !== 6) return false;
  if (PINS.has(pin)) return true;
  return PREFIXES.some((pre) => pin.startsWith(pre));
}

/** An explicit DTDC serviceable list is loaded (optional gate). */
const hasServiceList = () => PINS.size > 0 || PREFIXES.length > 0;

/**
 * DTDC is "live" once its API is enabled (DTDC_ENABLED=true) OR a serviceable list
 * is loaded. DTDC is a NATIONAL network booked via API, so it does not need a
 * hand-loaded pincode list to be the primary rail.
 */
export const dtdcConfigured = () =>
  String(process.env.DTDC_ENABLED).trim().toLowerCase() === "true" || hasServiceList();

/**
 * Choose the rail for an order's destination.
 *
 * OWNER RULE (2026-12-03): maximise DELIVERY SUCCESS / minimise RTO over cost.
 * DTDC (our own franchise, booked direct — far fewer fake-attempt RTOs) is the
 * PRIMARY rail nationwide once it's live; Velocity is the FALLBACK. A slightly
 * higher per-order freight is acceptable — one saved RTO outweighs it.
 *
 * @param {{pincode?:string}} dest
 * @returns {{rail:"dtdc"|"velocity"|"ithink", reason:string, dtdcServiceable:boolean}}
 */
export function chooseRail(dest = {}) {
  const pin = String(dest.pincode || "").replace(/\D/g, "").slice(0, 6);
  const serviceable = isDtdcServiceable(pin);

  if (dtdcConfigured()) {
    // If an explicit serviceable list exists, honour a NON-match as "use Velocity".
    // With no list loaded (the normal case), DTDC's national network takes it.
    const blockedByList = hasServiceList() && !serviceable;
    if (!blockedByList) {
      return {
        rail: "dtdc",
        reason: "DTDC primary — booked direct for best delivery success / lowest RTO (owner rule).",
        dtdcServiceable: serviceable,
      };
    }
    return {
      rail: "velocity",
      reason: "Pincode outside the DTDC serviceable list — Velocity fallback.",
      dtdcServiceable: serviceable,
    };
  }

  // DTDC not live yet -> Velocity (unchanged pre-go-live behaviour).
  return {
    rail: "velocity",
    reason: "DTDC not enabled yet — routed via Velocity. iThink is the manual fallback.",
    dtdcServiceable: serviceable,
  };
}

export const routingMeta = () => ({ dtdcConfigured: dtdcConfigured(), dtdcPincodes: PINS.size, dtdcPrefixes: PREFIXES.length });
