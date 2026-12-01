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

/** DTDC routing is "live" only once the franchise coverage list has entries. */
export const dtdcConfigured = () => PINS.size > 0 || PREFIXES.length > 0;

/**
 * Choose the rail for an order's destination.
 * @param {{pincode?:string}} dest
 * @returns {{rail:"dtdc"|"velocity"|"ithink", reason:string, dtdcServiceable:boolean}}
 */
export function chooseRail(dest = {}) {
  const pin = String(dest.pincode || "").replace(/\D/g, "").slice(0, 6);
  const serviceable = isDtdcServiceable(pin);
  if (dtdcConfigured() && serviceable) {
    return { rail: "dtdc", reason: "DTDC franchise serves this pincode — shipped direct (no middleman).", dtdcServiceable: true };
  }
  // Velocity is the default aggregator for everything DTDC-direct can't take.
  return {
    rail: "velocity",
    reason: dtdcConfigured()
      ? "Outside DTDC franchise coverage — routed via Velocity (best courier). iThink is the manual fallback."
      : "DTDC franchise coverage not loaded yet — routed via Velocity. iThink is the manual fallback.",
    dtdcServiceable: serviceable,
  };
}

export const routingMeta = () => ({ dtdcConfigured: dtdcConfigured(), dtdcPincodes: PINS.size, dtdcPrefixes: PREFIXES.length });
