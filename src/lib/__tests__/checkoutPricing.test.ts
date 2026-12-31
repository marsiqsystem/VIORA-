import { describe, it, expect } from "vitest";
import {
  PREPAID_DISCOUNT,
  COD_CHARGE,
  PARTIAL_COD_ADVANCE,
  bestTierFor,
  nextTierFor,
  fallbackCouponDiscount,
  computeCoinsOrder,
} from "@/lib/checkoutPricing";

// Money-flow regression guard. These are the numbers customers are actually
// charged (COD cash / Razorpay amount). If any of these change unintentionally,
// this test fails loudly before it reaches a real order.

describe("pricing constants", () => {
  it("holds the owner-approved offer values", () => {
    expect(PREPAID_DISCOUNT).toBe(25);
    expect(COD_CHARGE).toBe(49);
    expect(PARTIAL_COD_ADVANCE).toBe(150);
  });
});

describe("spend ladder — bestTierFor / nextTierFor", () => {
  it("picks the highest tier the subtotal qualifies for", () => {
    expect(bestTierFor(500)).toBeNull();
    expect(bestTierFor(999)?.code).toBe("CLUBVIORA");
    expect(bestTierFor(1598)?.code).toBe("CLUBVIORA");
    expect(bestTierFor(1599)?.code).toBe("CLUBVIORA15");
    expect(bestTierFor(5000)?.code).toBe("CLUBVIORA15");
  });

  it("points at the next tier still to unlock, null at the top", () => {
    expect(nextTierFor(500)?.code).toBe("CLUBVIORA");
    expect(nextTierFor(1000)?.code).toBe("CLUBVIORA15");
    expect(nextTierFor(1599)).toBeNull();
    expect(nextTierFor(9999)).toBeNull();
  });
});

describe("fallbackCouponDiscount", () => {
  it("applies the tier percent only when the minimum is met (code case-insensitive)", () => {
    expect(fallbackCouponDiscount("CLUBVIORA", 1000)).toBe(100); // 10% of 1000
    expect(fallbackCouponDiscount("clubviora", 1000)).toBe(100); // lower-case ok
    expect(fallbackCouponDiscount("CLUBVIORA", 500)).toBe(0); // below 999 min
    expect(fallbackCouponDiscount("CLUBVIORA15", 2000)).toBe(300); // 15% of 2000
    expect(fallbackCouponDiscount(undefined, 2000)).toBe(0);
  });
});

describe("computeCoinsOrder — the one place client & server agree on price", () => {
  it("COD bakes in the ₹49 charge; coins come off the base", () => {
    const r = computeCoinsOrder({ productSubtotal: 500, paymentMethod: "COD", coins: 75, ladderPercent: 0 });
    expect(r.base).toBe(549); // 500 + 49
    expect(r.usedCoins).toBe(75);
    expect(r.finalTotal).toBe(474); // 549 − 75
  });

  it("PREPAID has free delivery (no ₹49); 75 coins (≥ drop-at) means no extra ₹25", () => {
    const r = computeCoinsOrder({ productSubtotal: 500, paymentMethod: "PREPAID", coins: 75, ladderPercent: 0 });
    expect(r.base).toBe(500);
    expect(r.prepaidDiscount).toBe(0); // 75 ≥ PREPAID_COIN_DISCOUNT_DROP_AT (50)
    expect(r.finalTotal).toBe(425); // 500 − 75
  });

  it("PREPAID with few coins (< drop-at) still gets the ₹25 pay-online discount", () => {
    const r = computeCoinsOrder({ productSubtotal: 500, paymentMethod: "PREPAID", coins: 30, ladderPercent: 0 });
    expect(r.prepaidDiscount).toBe(25);
    expect(r.finalTotal).toBe(445); // 500 − 30 − 25
  });

  it("applies the ladder % on the post-coins remainder (COD, 10%)", () => {
    const r = computeCoinsOrder({ productSubtotal: 1000, paymentMethod: "COD", coins: 75, ladderPercent: 10 });
    expect(r.base).toBe(1049);
    expect(r.afterCoins).toBe(974);
    expect(r.ladderDiscount).toBe(97.4);
    expect(r.finalTotal).toBe(876.6); // 974 − 97.4
  });

  it("never lets coins drop the order to ₹0 (caps at base − 1)", () => {
    const r = computeCoinsOrder({ productSubtotal: 500, paymentMethod: "COD", coins: 100000, ladderPercent: 0 });
    expect(r.usedCoins).toBe(548); // floor(549) − 1
    expect(r.finalTotal).toBe(1);
  });
});
