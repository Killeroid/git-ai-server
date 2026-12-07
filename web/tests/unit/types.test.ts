import { describe, expect, it } from "vitest";
import type {
  ApiKeyListItem,
  DeviceInfo,
  DiscoverResult,
  InstallNonce,
  SessionInfo,
} from "../../src/lib/types";

// The fixture shape of T10's `session_info_shape` test (09 section 4.4, G36 item 2): a compile-time check through `satisfies`.
const session = {
  person_id: "0190d3f2-0000-7000-8000-000000000001",
  email: "erin@acme.test",
  display_name: "Erin",
  pending: false,
  home_org_slug: "acme",
  orgs: [
    { id: "0190d3f2-0000-7000-8000-0000000000a1", slug: "acme", name: "Acme", role: "member", is_home: true },
    {
      id: "0190d3f2-0000-7000-8000-0000000000a2",
      slug: "globex",
      name: "Globex",
      role: "admin",
      is_home: false,
    },
  ],
  platform_roles: [],
  platform_data_access: false,
  org: {
    id: "0190d3f2-0000-7000-8000-0000000000a1",
    slug: "acme",
    role: "member",
    teams: [{ id: "0190d3f2-0000-7000-8000-0000000000b1", name: "alpha" }],
    managed_teams: [],
    per_person_views: false,
    can_view_people: false,
    can_read_transcripts: false,
  },
} satisfies SessionInfo;

describe("wire types", () => {
  // DSH-025
  it("a SessionInfo fixture type-checks", () => {
    expect(session.org.role).toBe("member");
    const pending = {
      ...session,
      pending: true,
      home_org_slug: null,
      orgs: [],
      org: null,
    } satisfies SessionInfo;
    expect(pending.org).toBeNull();
  });

  // IDN-014, IDN-021, IDN-039
  it("the T11, T12 and T10 shapes type-check", () => {
    const device = {
      user_code: "BCDF-GHJK",
      status: "pending",
      expires_at: "2026-12-03T10:00:00Z",
    } satisfies DeviceInfo;
    const nonce = { nonce: "n", expires_at: "2026-12-03T11:00:00Z" } satisfies InstallNonce;
    const key = {
      id: "k1",
      name: "ci",
      key_prefix: "AbCd1234",
      principal_type: "ci",
      scopes: ["notes:read"],
      created_at: "2026-12-03T10:00:00Z",
      expires_at: null,
      last_used_at: null,
      revoked_at: null,
      created_by_active: false,
    } satisfies ApiKeyListItem;
    const discover = {
      methods: ["oidc", "email_code"],
      provider_id: "p1",
      provider_name: "Entra",
    } satisfies DiscoverResult;
    expect([device.status, nonce.nonce, key.created_by_active, discover.methods.length]).toEqual([
      "pending",
      "n",
      false,
      2,
    ]);
  });
});
