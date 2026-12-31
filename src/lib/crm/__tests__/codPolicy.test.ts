import { describe, it, expect } from "vitest";
import { decideCod } from "@/lib/crm/codPolicy";

// COD gate regression guard. decideCod is pure given (address, phoneHistory,
// extra) — it reads the baked rto-segments-data.json for area risk. The gate is
// enabled by default (COD_GATE_OFF unset in the test env). These lock in the
// owner-approved decision order so a refactor can't silently start blocking (or
// allowing) COD for the wrong shoppers.

describe("decideCod — gate decisions", () => {
  it("blocks COD in a fixed RED state (prepaid only)", () => {
    const d = decideCod({ state: "DELHI" }, null);
    expect(d.codAllowed).toBe(false);
    expect(d.forcePrepaid).toBe(true);
    expect(d.reason).toBe("red-zone-state");
  });

  it("blocks COD for a phone with a prior non-delivery, everywhere", () => {
    const d = decideCod({ state: "KARNATAKA" }, { priorFail: true } as any);
    expect(d.codAllowed).toBe(false);
    expect(d.reason).toBe("prior-order-not-received");
  });

  it("keeps COD for a proven-good returning customer even in a RED state", () => {
    const d = decideCod({ state: "DELHI" }, { provenGood: true } as any);
    expect(d.codAllowed).toBe(true);
    expect(d.reason).toBe("trusted-returning-customer");
  });

  it("allows COD in a mid-tier area when the address is complete", () => {
    const d = decideCod({ state: "KARNATAKA" }, null, {});
    expect(d.codAllowed).toBe(true);
  });

  it("forces prepaid in a mid-tier area when the address has no house/flat number", () => {
    // This is exactly the 560001 (Karnataka ~65%) behaviour: same area allows
    // COD with a full address, refuses it with a weak one — per-shopper, not a
    // rule change.
    const d = decideCod({ state: "KARNATAKA", pincode: "560001" }, null, { line1: "near the park" });
    expect(d.codAllowed).toBe(false);
    expect(d.reason).toBe("risky-area-weak-address");
  });
});
