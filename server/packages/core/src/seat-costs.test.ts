// T39: `seatCosts.validate` (CST-001).
import { describe, expect, it } from "vitest";
import { AppError } from "./error.js";
import type { JsonValue } from "./json.js";
import { validate } from "./seat-costs.js";

function rejection(value: JsonValue): AppError {
  try {
    validate(value);
  } catch (e) {
    expect(e).toBeInstanceOf(AppError);
    return AppError.from(e);
  }
  throw AppError.internal("validate accepted the value");
}

describe("seatCosts.validate", () => {
  // CST-001
  it("validate_rejects_negative_price", () => {
    const e = rejection([{ product: "x", monthly_price: -1 }]);
    expect(e.code).toBe("invalid_request");
    expect(e.message).toContain("seat_costs[0].monthly_price must be");
  });

  // CST-001
  it("validate_rejects_duplicate_product", () => {
    const e = rejection([
      { product: "x", monthly_price: 1 },
      { product: "x", monthly_price: 2 },
    ]);
    expect(e.code).toBe("invalid_request");
    expect(e.message).toContain("seat_costs[1]");
  });

  // CST-001
  it("validate_defaults_currency", () => {
    expect(validate([{ product: "claude_code", monthly_price: 100, licence_group_id: "g" }])).toEqual([
      { product: "claude_code", monthly_price: 100, currency: "USD", licence_group_id: "g" },
    ]);
    expect(validate([])).toEqual([]);
    expect(validate([{ product: "p", monthly_price: 30.01, currency: "EUR" }])).toEqual([
      { product: "p", monthly_price: 30.01, currency: "EUR", licence_group_id: null },
    ]);
  });

  // CST-001
  it("validate_rejects_malformed_items", () => {
    const cases: [JsonValue, string][] = [
      [{ product: "x", monthly_price: 1 }, "seat_costs must be an array"],
      ["x", "seat_costs must be an array"],
      [[1], "seat_costs[0] must be an object"],
      [[{ product: "", monthly_price: 1 }], "seat_costs[0].product"],
      [[{ monthly_price: 1 }], "seat_costs[0].product"],
      [[{ product: "x" }], "seat_costs[0].monthly_price"],
      [[{ product: "x", monthly_price: "3" }], "seat_costs[0].monthly_price"],
      [[{ product: "x", monthly_price: 1.005 }], "seat_costs[0].monthly_price"],
      [
        [
          { product: "a", monthly_price: 1 },
          { product: "x", monthly_price: 1, currency: "usd" },
        ],
        "seat_costs[1].currency",
      ],
      [[{ product: "x", monthly_price: 1, currency: "US" }], "seat_costs[0].currency"],
      [[{ product: "x", monthly_price: 1, licence_group_id: 5 }], "seat_costs[0].licence_group_id"],
      [[{ product: "x", monthly_price: 1, licence_group_id: "" }], "seat_costs[0].licence_group_id"],
    ];
    for (const [value, fragment] of cases) {
      const e = rejection(value);
      expect(e.code).toBe("invalid_request");
      expect(e.message).toContain(fragment);
    }
  });

  // CST-001
  it("validate_accepts_zero_and_two_decimals", () => {
    expect(validate([{ product: "x", monthly_price: 0 }])[0]?.monthly_price).toBe(0);
    expect(validate([{ product: "x", monthly_price: 19.99, licence_group_id: null }])[0]?.monthly_price).toBe(
      19.99,
    );
  });
});
