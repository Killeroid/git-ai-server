// Wire types copied from 09 section 4.4 (property names exactly as the contract spells them, no case conversion),
// plus DeviceInfo and the install nonce from T11 (docs/tasks/T11-device-flow.md, "Interfaces you provide"), the
// `POST /auth/discover` answer from T10 (`DiscoverResult`, server/packages/core/src/directory/people.ts) and the
// `created_by_active` field of `GET /v1/api-keys` (T12, server/packages/core/src/auth/keys.ts).

export type OrgRole = "member" | "manager" | "admin";
export type PlatformRole = "superuser" | "operator" | "analyst";

export type SessionInfo = {
  person_id: string;
  email: string;
  display_name: string;
  pending: boolean;
  home_org_slug: string | null;
  orgs: { id: string; slug: string; name: string; role: OrgRole; is_home: boolean }[];
  platform_roles: PlatformRole[];
  platform_data_access: boolean;
  org: {
    id: string;
    slug: string;
    role: OrgRole;
    teams: { id: string; name: string }[];
    managed_teams: { id: string; name: string }[];
    per_person_views: boolean;
    can_view_people: boolean;
    can_read_transcripts: boolean;
  } | null;
};

export type ApiKey = {
  id: string;
  name: string;
  key_prefix: string;
  principal_type: "service" | "ci" | "personal";
  scopes: string[];
  created_at: string;
  expires_at: string | null;
  last_used_at: string | null;
  revoked_at: string | null;
};
export type ApiKeyCreated = ApiKey & { key: string }; // returned once, on POST

/** An element of `GET /v1/api-keys`: `created_by_active` is false when the creator left (IDN-039). */
export type ApiKeyListItem = ApiKey & { created_by_active: boolean | null };

export type Transcript = {
  session_key: string;
  agent: string;
  repo_url: string | null;
  owner_person_id: string | null;
  events: { event_ts: string; external_event_id: string; kind: string; raw_json: unknown }[];
};

export type PrAttribution = {
  pr_id: string;
  repo_id: string;
  number: number;
  title: string;
  merge_method: "merge" | "squash" | "rebase" | null;
  state: "open" | "closed" | "merged";
  ai_share_landed: number | null;
  files: {
    path: string;
    lines: {
      line: number;
      kind: "ai" | "human" | "untracked";
      session_key: string | null;
      agent: string | null;
      model: string | null;
    }[];
  }[];
};

export type CoverageRow = {
  scope: "org" | "team" | "repo";
  id: string;
  name: string;
  tracked: number;
  bot: number;
  untracked: number;
  pending: number;
  coverage: number;
};

export type DeviceInfo = { user_code: string; status: "pending" | "approved" | "denied"; expires_at: string };
export type InstallNonce = { nonce: string; expires_at: string };

export type DiscoverResult = {
  methods: ("oidc" | "email_code")[];
  provider_id?: string;
  provider_name?: string;
};
