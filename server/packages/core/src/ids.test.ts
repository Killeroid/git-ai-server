import { describe, expect, it } from "vitest";
import { AppError } from "./error.js";
import { newId, toSafeInt } from "./ids.js";

describe("ids", () => {
  // PLT-022
  it("new_id_is_v7_and_ordered", () => {
    const a = newId();
    const b = newId();
    for (const id of [a, b]) {
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    }
    expect(b > a).toBe(true);
  });

  it("to_safe_int", () => {
    expect(toSafeInt("42")).toBe(42);
    expect(toSafeInt("-7")).toBe(-7);
    expect(() => toSafeInt("9007199254740993")).toThrow(AppError);
    expect(() => toSafeInt("x")).toThrow(AppError);
    expect(() => toSafeInt("1.5")).toThrow(AppError);
  });
});
