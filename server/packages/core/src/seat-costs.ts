// Owned by T39 (09 section 6.2, SPECS CST-001). The `seat_costs` setting: an array of seat prices per product. T40 calls
// `validate` before saving the setting; `seat_sync` reads the validated value.
import { z } from "zod";
import { AppError } from "./error.js";
import type { JsonValue } from "./json.js";

export const seatCostSchema = z.object({
  product: z.string().min(1),
  /** At most 2 decimals; checked in `validate`. */
  monthly_price: z.number().min(0),
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .default("USD"),
  licence_group_id: z.string().min(1).nullable().default(null),
});

export type SeatCost = z.infer<typeof seatCostSchema>;

const FIELDS = ["product", "monthly_price", "currency", "licence_group_id"];

function hasTwoDecimals(price: number): boolean {
  const cents = price * 100;
  return Math.abs(cents - Math.round(cents)) < 1e-6;
}

function isRecord(value: JsonValue): value is Record<string, JsonValue> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The first field of an item that does not fit the schema, as a message naming the index. */
function fieldMessage(item: Record<string, JsonValue>, index: number): string {
  const parsed = seatCostSchema.safeParse(item);
  const at = `seat_costs[${String(index)}]`;
  if (!parsed.success) {
    const field = String(parsed.error.issues[0]?.path[0] ?? "");
    if (field === "monthly_price") {
      return `${at}.monthly_price must be a number ≥ 0`;
    }
    if (field === "currency") {
      return `${at}.currency must be a 3-letter upper-case code`;
    }
    if (field === "licence_group_id") {
      return `${at}.licence_group_id must be a non-empty string or null`;
    }
    return `${at}.product must be a non-empty string`;
  }
  const unknown = Object.keys(item).find((k) => !FIELDS.includes(k));
  if (unknown !== undefined) {
    return `${at}.${unknown} is not a known field`;
  }
  if (!hasTwoDecimals(parsed.data.monthly_price)) {
    return `${at}.monthly_price must have at most 2 decimals`;
  }
  return "";
}

/** Used by T40 before saving the `seat_costs` setting. Throws `AppError.invalidRequest` naming the bad index. */
export function validate(value: JsonValue): SeatCost[] {
  if (!Array.isArray(value)) {
    throw AppError.invalidRequest("seat_costs must be an array");
  }
  const out: SeatCost[] = [];
  const seen = new Set<string>();
  value.forEach((item, index) => {
    if (!isRecord(item)) {
      throw AppError.invalidRequest(`seat_costs[${String(index)}] must be an object`);
    }
    const problem = fieldMessage(item, index);
    if (problem !== "") {
      throw AppError.invalidRequest(problem);
    }
    const seat = seatCostSchema.parse(item);
    if (seen.has(seat.product)) {
      throw AppError.invalidRequest(`seat_costs[${String(index)}].product ${seat.product} is listed twice`);
    }
    seen.add(seat.product);
    out.push(seat);
  });
  return out;
}
