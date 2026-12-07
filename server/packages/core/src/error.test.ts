import { RestError } from "@azure/storage-blob";
import { NoResultError } from "kysely";
import { describe, expect, it } from "vitest";
import { AppError } from "./error.js";

describe("AppError", () => {
  // IDN-035
  it("app_error_status_codes", () => {
    const cases: [AppError, number, string, string][] = [
      [AppError.unauthenticated(), 401, "unauthenticated", "unauthenticated"],
      [AppError.forbidden("no"), 403, "forbidden", "forbidden"],
      [AppError.perPersonDisabled(), 403, "per_person_disabled", "per_person_disabled"],
      [AppError.notFound("row"), 404, "not_found", "not_found"],
      [AppError.invalidRequest("bad"), 400, "invalid_request", "invalid_request"],
      [AppError.conflict("dup"), 409, "conflict", "conflict"],
      [AppError.notImplemented(), 501, "not_implemented", "not_implemented"],
      [AppError.internal(new RangeError("secret detail")), 500, "internal", "internal"],
      [AppError.coded(403, "pending_approval", "awaiting approval"), 403, "pending_approval", "coded"],
    ];
    for (const [e, status, code, kind] of cases) {
      expect(e.status, code).toBe(status);
      expect(e.code, code).toBe(code);
      expect(e.kind, code).toBe(kind);
      expect(e).toBeInstanceOf(Error);
    }
  });

  it("public_message_never_leaks_internals", () => {
    const cause = new RangeError("connection string postgres://u:pw@h");
    const e = AppError.internal(cause);
    expect(e.publicMessage()).toBe("internal error");
    expect(e.message).not.toContain("pw");
    expect(e.cause).toBe(cause);
    expect(AppError.forbidden("not yours").publicMessage()).toBe("not yours");
    expect(AppError.coded(409, "setting_locked", "locked").publicMessage()).toBe("locked");
  });

  it("app_error_from", () => {
    const own = AppError.conflict("x");
    expect(AppError.from(own)).toBe(own);
    expect(AppError.from(new NoResultError({ kind: "SelectQueryNode" })).code).toBe("not_found");
    const rest = new RestError("missing", { statusCode: 404 });
    expect(AppError.from(rest).code).toBe("not_found");
    expect(AppError.from(new RestError("boom", { statusCode: 500 })).code).toBe("internal");
    const plain = new RangeError("x");
    const wrapped = AppError.from(plain);
    expect(wrapped.code).toBe("internal");
    expect(wrapped.cause).toBe(plain);
  });
});
