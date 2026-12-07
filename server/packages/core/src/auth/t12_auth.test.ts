// T12 unit tests (no stores): key generation, header decoding, the scope matrix, the principal helpers and the
// parts of the policy that never touch the database. The policy matrix that reads `team_managers` and the
// membership table is in server/packages/api/test/t12_policy.int.test.ts (it needs a migrated database).
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { AppError } from "../error.js";
import type { Tx } from "../db/index.js";
import {
  API_KEY_SCOPES,
  auditActor,
  decodeAuthorIdentity,
  generateKey,
  hasScope,
  hashKey,
  isAdminOf,
  isOrgAdmin,
  isPending,
  personId,
  policy,
  principalId,
  principalTypeStr,
  requireScope,
  type PlatformRole,
  type Principal,
} from "./index.js";

const ORG = "01920000-0000-7000-8000-000000000001";
const OTHER_ORG = "01920000-0000-7000-8000-000000000002";
const PERSON = "01920000-0000-7000-8000-0000000000aa";
const OTHER = "01920000-0000-7000-8000-0000000000ab";
const KEY = "01920000-0000-7000-8000-0000000000bb";

function member(role: "member" | "manager" | "admin", org = ORG, person = PERSON): Principal {
  return {
    kind: "user",
    person_id: person,
    org: { org_id: org, via: { kind: "membership", role } },
    platform: [],
  };
}
function viaPlatform(role: PlatformRole, org = ORG, person = PERSON): Principal {
  return {
    kind: "user",
    person_id: person,
    org: { org_id: org, via: { kind: "platform", role } },
    platform: [{ role, org_ids: null }],
  };
}
const personal: Principal = {
  kind: "personal",
  key_id: KEY,
  person_id: PERSON,
  org_id: ORG,
  scopes: ["analyze:read"],
};
const service = (scopes: string[], org: string | null = ORG): Principal => ({
  kind: "service",
  key_id: KEY,
  org_id: org,
  scopes,
});
const pending: Principal = { kind: "pending", person_id: PERSON, org_id: ORG };

/** A transaction that fails the test when the policy touches it: these cases need no query. */
const noDb = new Proxy(
  {},
  {
    get(): never {
      throw AppError.internal("the policy must not query for this principal");
    },
  },
);
function dbFree(): Tx {
  // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion, @typescript-eslint/no-unsafe-class-instance-assignment -- a guard object that throws on any use
  return noDb as Tx;
}

describe("api key format", () => {
  // IDN-023
  it("generate_key_format", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const k = generateKey();
      expect(k.key).toMatch(/^gai_[0-9A-Za-z]{40}$/);
      expect(k.prefix).toBe(k.key.slice(4, 12));
      expect(k.prefix).toHaveLength(8);
      expect(k.hash).toMatch(/^[0-9a-f]{64}$/);
      expect(k.hash).toBe(createHash("sha256").update(k.key).digest("hex"));
      expect(hashKey(k.key)).toBe(k.hash);
      seen.add(k.key);
    }
    expect(seen.size).toBe(200);
  });
});

describe("X-Author-Identity", () => {
  // ING-018
  it("decode_author_identity_cases", () => {
    expect(decodeAuthorIdentity("Ada L%C3%B6w <ada@x.test>")).toBe("Ada Löw <ada@x.test>");
    expect(decodeAuthorIdentity("100%25 <a@b>")).toBe("100% <a@b>");
    expect(decodeAuthorIdentity("bad %ZZ")).toBe("bad %ZZ");
    expect(decodeAuthorIdentity("truncated %4")).toBe("truncated %4");
    expect(decodeAuthorIdentity("trailing %")).toBe("trailing %");
    expect(decodeAuthorIdentity("plain <p@q.test>")).toBe("plain <p@q.test>");
    expect(decodeAuthorIdentity("%e2%82%ac")).toBe("€");
    // an invalid UTF-8 sequence becomes a replacement character; it never throws
    expect(decodeAuthorIdentity("x%FFy")).toBe("x�y");
    // text that is already non-ASCII is kept as it is
    expect(decodeAuthorIdentity("Zoë %C3%A9")).toBe("Zoë é");
  });
});

describe("scopes", () => {
  const CLI = ["notes:read", "notes:write", "metrics:write", "logs:write", "cas:write"];

  // IDN-029 (09 section 10 B2, G26, G37, G39, G40): thirteen scopes
  it("scope_matrix", () => {
    expect(API_KEY_SCOPES).toHaveLength(13);
    expect(new Set(API_KEY_SCOPES).size).toBe(13);
    for (const scope of API_KEY_SCOPES) {
      const cliScope = CLI.includes(scope);
      for (const p of [member("member"), member("admin"), viaPlatform("superuser"), pending]) {
        expect(hasScope(p, scope), `${p.kind} ${scope}`).toBe(cliScope);
      }
      expect(hasScope(personal, scope), `personal ${scope}`).toBe(scope === "analyze:read");
      expect(hasScope(service([scope]), scope)).toBe(true);
      expect(hasScope(service(["notes:read"]), scope)).toBe(scope === "notes:read");
    }
    expect(hasScope(member("member"), "not:a:scope")).toBe(false);
    expect(hasScope(service([]), "notes:read")).toBe(false);
  });

  // IDN-029: a missing scope is 403 `forbidden`
  it("require_scope_throws_forbidden", () => {
    expect(() => {
      requireScope(personal, "notes:write");
    }).toThrow(AppError);
    try {
      requireScope(personal, "notes:write");
    } catch (e) {
      expect(e).toMatchObject({ status: 403, code: "forbidden" });
    }
    expect(() => {
      requireScope(service(["notes:write"]), "notes:write");
    }).not.toThrow();
    expect(() => {
      requireScope(pending, "notes:write");
    }).not.toThrow();
    expect(() => {
      requireScope(pending, "analyze:read");
    }).toThrow(AppError);
  });
});

describe("principal helpers", () => {
  // 09 section 5.2
  it("principal_helpers", () => {
    expect(personId(member("member"))).toBe(PERSON);
    expect(personId(personal)).toBe(PERSON);
    expect(personId(pending)).toBe(PERSON);
    expect(personId(service(["notes:read"]))).toBeNull();
    expect(isPending(pending)).toBe(true);
    expect(isPending(member("member"))).toBe(false);
    expect(auditActor(member("admin"))).toBe(PERSON);
    expect(auditActor(pending)).toBe(PERSON);
    expect(auditActor(personal)).toBeNull();
    expect(auditActor(service(["notes:read"]))).toBeNull();
    expect(principalId(member("member"))).toBe(PERSON);
    expect(principalId(pending)).toBe(PERSON);
    expect(principalId(personal)).toBe(KEY);
    expect(principalId(service(["notes:read"], null))).toBe(KEY);
    expect(principalTypeStr(member("member"))).toBe("user");
    expect(principalTypeStr(pending)).toBe("user");
    expect(principalTypeStr(personal)).toBe("personal");
    expect(principalTypeStr(service([]))).toBe("service");
  });

  // IDN-024: admin of a given org needs the principal's org context to be that org
  it("is_admin_of_checks_the_org", () => {
    expect(isAdminOf(member("admin"), ORG)).toBe(true);
    expect(isAdminOf(member("admin"), OTHER_ORG)).toBe(false);
    expect(isAdminOf(viaPlatform("superuser"), ORG)).toBe(true);
    expect(isAdminOf(viaPlatform("superuser"), OTHER_ORG)).toBe(false);
    expect(isAdminOf(member("member"), ORG)).toBe(false);
    expect(isAdminOf(personal, ORG)).toBe(false);
  });

  // IDN-034, ORG-009: an org admin by membership, or a platform superuser with data access (via `platform`)
  it("is_org_admin_cases", () => {
    expect(isOrgAdmin(member("admin"))).toBe(true);
    expect(isOrgAdmin(member("manager"))).toBe(false);
    expect(isOrgAdmin(member("member"))).toBe(false);
    expect(isOrgAdmin(viaPlatform("superuser"))).toBe(true);
    expect(isOrgAdmin(viaPlatform("operator"))).toBe(false);
    expect(isOrgAdmin(viaPlatform("analyst"))).toBe(false);
    // a platform grant without an org context is not admin of anything
    expect(
      isOrgAdmin({
        kind: "user",
        person_id: PERSON,
        org: null,
        platform: [{ role: "superuser", org_ids: null }],
      }),
    ).toBe(false);
    expect(isOrgAdmin(personal)).toBe(false);
    expect(isOrgAdmin(service(["admin:settings"]))).toBe(false);
    expect(isOrgAdmin(pending)).toBe(false);
  });
});

describe("transcript policy", () => {
  // D41, D63 (09 section 10 G34 item 10)
  it("transcript_policy", () => {
    expect(policy.canReadTranscript(member("member"), PERSON)).toBe(true); // owner
    expect(policy.canReadTranscript(member("admin"), OTHER)).toBe(true);
    expect(policy.canReadTranscript(viaPlatform("superuser"), OTHER)).toBe(true);
    expect(policy.canReadTranscript(viaPlatform("analyst"), OTHER)).toBe(false);
    expect(policy.canReadTranscript(viaPlatform("operator"), OTHER)).toBe(false);
    expect(policy.canReadTranscript(member("manager"), OTHER)).toBe(false);
    expect(policy.canReadTranscript(member("member"), OTHER)).toBe(false);
    expect(policy.canReadTranscript(member("member"), null)).toBe(false);
    expect(policy.canReadTranscript(service(["analyze:read"]), OTHER)).toBe(false);
    expect(policy.canReadTranscript(personal, PERSON)).toBe(false); // a personal key is analyze:read, not a session
    expect(policy.canReadTranscript(pending, PERSON)).toBe(false);
    // a superuser grant that never became an org context (PLATFORM_DATA_ACCESS=none, ORG-010) reads nothing
    expect(
      policy.canReadTranscript(
        { kind: "user", person_id: PERSON, org: null, platform: [{ role: "superuser", org_ids: null }] },
        OTHER,
      ),
    ).toBe(false);
  });
});

describe("policy without the database", () => {
  // PRV-005, PRV-006: the principals that never need a query
  it("viewable_people_without_a_query", async () => {
    expect(await policy.viewablePeople(dbFree(), ORG, member("member"))).toEqual({
      kind: "only",
      person_ids: [PERSON],
    });
    expect(await policy.viewablePeople(dbFree(), ORG, personal)).toEqual({
      kind: "only",
      person_ids: [PERSON],
    });
    expect(await policy.viewablePeople(dbFree(), ORG, service(["analyze:read"]))).toEqual({
      kind: "only",
      person_ids: [],
    });
    expect(await policy.viewablePeople(dbFree(), ORG, pending)).toEqual({ kind: "only", person_ids: [] });
    expect(await policy.viewablePeople(dbFree(), ORG, member("admin"))).toEqual({ kind: "all" });
    expect(await policy.viewablePeople(dbFree(), ORG, viaPlatform("superuser"))).toEqual({ kind: "all" });
    expect(await policy.viewablePeople(dbFree(), ORG, viaPlatform("analyst"))).toEqual({ kind: "all" });
    // an operator has no org data
    expect(await policy.viewablePeople(dbFree(), ORG, viaPlatform("operator"))).toEqual({
      kind: "only",
      person_ids: [PERSON],
    });
    // the principal's org is another org: own data only (an admin of org A sees nobody in org B)
    expect(await policy.viewablePeople(dbFree(), OTHER_ORG, member("admin"))).toEqual({
      kind: "only",
      person_ids: [PERSON],
    });
    expect(await policy.viewablePeople(dbFree(), OTHER_ORG, viaPlatform("superuser"))).toEqual({
      kind: "only",
      person_ids: [PERSON],
    });
  });

  it("can_view_own_data_and_nothing_else_without_a_query", async () => {
    expect(await policy.canViewPerson(dbFree(), ORG, member("member"), PERSON)).toBe(true);
    expect(await policy.canViewPerson(dbFree(), ORG, member("member"), OTHER)).toBe(false);
    expect(await policy.canViewPerson(dbFree(), ORG, personal, PERSON)).toBe(true);
    expect(await policy.canViewPerson(dbFree(), ORG, personal, OTHER)).toBe(false);
    expect(await policy.canViewPerson(dbFree(), ORG, service(["analyze:read"]), OTHER)).toBe(false);
    expect(await policy.canViewPerson(dbFree(), ORG, pending, OTHER)).toBe(false);
    expect(await policy.canViewPerson(dbFree(), ORG, pending, PERSON)).toBe(false);
  });
});
