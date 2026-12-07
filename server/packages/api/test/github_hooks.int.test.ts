// T22 integration tests: POST /hooks/github (signature, idempotency, dispatch, inline installation handling) against
// a migrated scratch database. Implements ORG-004, GH-001, GH-003, GH-004, GH-005, GH-006, GH-007, GH-008, GH-009,
// GH-013 (redirect alias on rename) and GH-039 (member and organization events trigger identity_sync).
import { createHash, createHmac } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { Writable } from "node:stream";
import { createLogger, newId, type Uuid } from "@gitai/core";
import { normalizeRepoUrl, urlKey } from "@gitai/compat";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { createAppState } from "../src/state.js";
import { createScratch, type Scratch } from "./support.js";

const SECRET = "whsec_test_secret_for_t22";
const FIXTURES = resolve(import.meta.dirname, "../../../../tests/fixtures/github");
const DEFAULT_ORG = "01920000-0000-7000-8000-000000000001";
const NOW = new Date("2026-12-02T09:30:00Z");

let scratch: Scratch;
let app: FastifyInstance;
/** Everything the api logged (pino lines), to prove no payload text reaches the log. */
const logged: string[] = [];

const asRecord = (x: unknown): Record<string, unknown> => z.record(z.string(), z.unknown()).parse(x);

/** A fixture as bytes, with each `{{sha:name}}` replaced by a stable 40-hex stand-in. */
function fixture(path: string, edit?: (doc: Record<string, unknown>) => void): Buffer {
  const text = readFileSync(join(FIXTURES, path), "utf8").replace(
    /\{\{sha:([a-z0-9_]+)\}\}/g,
    (_m, name: string) => createHash("sha1").update(name).digest("hex"),
  );
  if (edit === undefined) {
    return Buffer.from(text);
  }
  const record = asRecord(JSON.parse(text));
  edit(record);
  return Buffer.from(JSON.stringify(record));
}

function sign(body: Buffer, secret = SECRET): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

let counter = 0;
function deliveryId(): string {
  counter += 1;
  return `00000000-0000-4000-8000-${String(counter).padStart(12, "0")}`;
}

interface Post {
  status: number;
  json: unknown;
  delivery: string;
}

async function post(
  event: string,
  body: Buffer,
  opts: { delivery?: string; signature?: string | null; secret?: string } = {},
): Promise<Post> {
  const delivery = opts.delivery ?? deliveryId();
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-github-event": event,
    "x-github-delivery": delivery,
  };
  const signature = opts.signature === undefined ? sign(body, opts.secret) : opts.signature;
  if (signature !== null) {
    headers["x-hub-signature-256"] = signature;
  }
  const res = await app.inject({ method: "POST", url: "/hooks/github", headers, payload: body });
  return { status: res.statusCode, json: res.json(), delivery };
}

async function rows<T extends Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
  return (await scratch.owner.query<T>(sql, params)).rows;
}
async function count(table: string): Promise<number> {
  return Number((await rows<{ n: string }>(`SELECT count(*) AS n FROM ${table}`))[0]?.n);
}

beforeAll(async () => {
  scratch = await createScratch({ GITHUB_WEBHOOK_SECRET: SECRET, GITHUB_API_URL: "http://127.0.0.1:1" });
  scratch.stores.test_clock?.set(NOW);
  const sink = new Writable({
    write(chunk: Buffer, _enc, done) {
      logged.push(chunk.toString("utf8"));
      done();
    },
  });
  const log = createLogger("t22-test", "debug", sink);
  app = await buildApp(createAppState({ ...scratch.stores, log }));
});
afterAll(async () => {
  await app.close();
  await scratch.drop();
});
beforeEach(async () => {
  await scratch.owner.query(
    "TRUNCATE webhook_deliveries, jobs, repo_aliases, repos, git_installations CASCADE",
  );
  await scratch.owner.query("DELETE FROM orgs WHERE NOT is_default");
});

const installAll = (): Promise<Post> => post("installation", fixture("installation/created.json"));

describe("signature (GH-004)", () => {
  it("valid_signature_is_accepted: 202, one delivery with its action, one pr_upsert job", async () => {
    const r = await post("pull_request", fixture("pull_request/opened.json"));
    expect(r.status).toBe(202);
    expect(r.json).toEqual({ status: "accepted" });
    const d = await rows<{
      org_id: string;
      event: string;
      action: string;
      delivery_id: string;
      received_at: Date;
    }>("SELECT org_id, event, action, delivery_id, received_at FROM webhook_deliveries");
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({
      org_id: DEFAULT_ORG,
      event: "pull_request",
      action: "opened",
      delivery_id: r.delivery,
    });
    expect(d[0]?.received_at).toEqual(NOW);
    const j = await rows<{ kind: string; payload: unknown; dedupe_key: string; org_id: string }>(
      "SELECT kind, payload, dedupe_key, org_id FROM jobs",
    );
    expect(j).toEqual([
      {
        kind: "pr_upsert",
        payload: { delivery_id: r.delivery },
        dedupe_key: `delivery:${r.delivery}`,
        org_id: DEFAULT_ORG,
      },
    ]);
  });

  it("invalid_signature_is_rejected: wrong secret, missing, truncated or malformed header are 401 and store nothing", async () => {
    const body = fixture("pull_request/opened.json");
    const good = sign(body);
    const attempts: (string | null)[] = [
      sign(body, "another-secret"),
      null,
      good.slice(0, good.length - 2),
      good.slice(0, 20),
      "sha256=",
      good.replace("sha256=", ""),
      `sha1=${good.slice("sha256=".length, "sha256=".length + 40)}`,
      "",
    ];
    for (const signature of attempts) {
      const r = await post("pull_request", body, { signature });
      expect(r.status, String(signature)).toBe(401);
      expect(r.json).toMatchObject({ error: { code: "unauthenticated" } });
    }
    expect(await count("webhook_deliveries")).toBe(0);
    expect(await count("jobs")).toBe(0);
  });

  it("exact_bytes: the same JSON re-serialised differently fails the signature of the original", async () => {
    const original = fixture("pull_request/opened.json");
    const signature = sign(original);
    const pretty = Buffer.from(JSON.stringify(JSON.parse(original.toString("utf8")), null, 4));
    expect((await post("pull_request", pretty, { signature })).status).toBe(401);
    expect(
      (await post("pull_request", Buffer.concat([original, Buffer.from("\n")]), { signature })).status,
    ).toBe(401);
    expect((await post("pull_request", original, { signature })).status).toBe(202);
  });

  it("a signature over a different event delivery does not authenticate another body", async () => {
    const a = fixture("push/alpha_main.json");
    const b = fixture("push/alpha_feature.json");
    expect((await post("push", b, { signature: sign(a) })).status).toBe(401);
  });

  it("missing event or delivery headers with a valid signature are 400", async () => {
    const body = fixture("ping/default.json");
    const base = { "content-type": "application/json", "x-hub-signature-256": sign(body) };
    const noEvent = await app.inject({
      method: "POST",
      url: "/hooks/github",
      headers: { ...base, "x-github-delivery": "d1" },
      payload: body,
    });
    expect(noEvent.statusCode).toBe(400);
    const noDelivery = await app.inject({
      method: "POST",
      url: "/hooks/github",
      headers: { ...base, "x-github-event": "ping" },
      payload: body,
    });
    expect(noDelivery.statusCode).toBe(400);
    expect(noDelivery.json()).toMatchObject({ error: { code: "invalid_request" } });
  });

  it("a signed body that is not a JSON object is 400 and stores nothing", async () => {
    for (const text of ["not json", "[1,2]", "null", ""]) {
      const r = await post("ping", Buffer.from(text));
      expect(r.status, text).toBe(400);
    }
    expect(await count("webhook_deliveries")).toBe(0);
  });

  it("body_too_large: 26 MiB is 413 in the api error shape", async () => {
    const big = Buffer.alloc(26 * 1024 * 1024, 0x20);
    const res = await app.inject({
      method: "POST",
      url: "/hooks/github",
      headers: {
        "content-type": "application/json",
        "x-github-event": "push",
        "x-github-delivery": "big",
        "x-hub-signature-256": sign(big),
      },
      payload: big,
    });
    expect(res.statusCode).toBe(413);
    expect(res.json()).toMatchObject({ error: { code: "invalid_request" } });
    expect(await count("webhook_deliveries")).toBe(0);
  });

  it("a body above the 1 MiB app default but under 25 MiB is accepted (route limit)", async () => {
    const body = fixture("ping/default.json", (d) => {
      d.padding = "x".repeat(2 * 1024 * 1024);
    });
    expect((await post("ping", body)).status).toBe(202);
  });
});

describe("hostile payloads and limits", () => {
  it("a payload with a \\u0000 escape is stored once with U+FFFD, the job is queued, nothing of it is logged (T22-R1)", async () => {
    logged.length = 0;
    const body = fixture("push/alpha_main.json", (d) => {
      d.note = "before\u0000SECRET-MARKER-after";
      d["key\u0000SECRET-KEY"] = { nested: ["x\u0000SECRET-NESTED"] };
    });
    expect(body.toString("utf8")).toContain("\\u0000");
    const r = await post("push", body);
    expect(r.status).toBe(202);
    expect(await count("webhook_deliveries")).toBe(1);
    const row = await rows<{ note: string; nested: string }>(
      "SELECT payload->>'note' AS note, payload->'key\uFFFDSECRET-KEY'->'nested'->>0 AS nested FROM webhook_deliveries",
    );
    expect(row).toEqual([{ note: "before\uFFFDSECRET-MARKER-after", nested: "x\uFFFDSECRET-NESTED" }]);
    expect(await rows("SELECT kind FROM jobs")).toEqual([{ kind: "push_record" }]);
    expect(logged.join("")).not.toContain("SECRET-");
    // a literal backslash followed by u0000 is not an escape and is stored as sent
    const literal = fixture("push/alpha_main.json", (d) => {
      d.note = "a\\u0000b";
    });
    expect((await post("push", literal)).status).toBe(202);
    const kept = await rows<{ note: string }>(
      "SELECT payload->>'note' AS note FROM webhook_deliveries ORDER BY received_at DESC, id DESC",
    );
    expect(kept.map((x) => x.note)).toContain("a\\u0000b");
  });

  it("25 MiB is accepted and 25 MiB + 1 is 413 (T22-R4 boundary)", async () => {
    const limit = 25 * 1024 * 1024;
    const pad = (n: number): Buffer => Buffer.concat([Buffer.from("{}"), Buffer.alloc(n - 2, 0x20)]);
    expect((await post("ping", pad(limit))).status).toBe(202);
    const over = pad(limit + 1);
    const res = await app.inject({
      method: "POST",
      url: "/hooks/github",
      headers: {
        "content-type": "application/json",
        "x-github-event": "ping",
        "x-github-delivery": "over",
        "x-hub-signature-256": sign(over),
      },
      payload: over,
    });
    expect(res.statusCode).toBe(413);
    expect(await count("webhook_deliveries")).toBe(1);
  });
});

describe("idempotency (GH-005)", () => {
  it("12 simultaneous identical deliveries give one 202, eleven 200, one row and one job", async () => {
    const body = fixture("pull_request/opened.json");
    const delivery = deliveryId();
    const results = await Promise.all(
      Array.from({ length: 12 }, () => post("pull_request", body, { delivery })),
    );
    expect(results.filter((r) => r.status === 202)).toHaveLength(1);
    expect(results.filter((r) => r.status === 200)).toHaveLength(11);
    expect(await count("webhook_deliveries")).toBe(1);
    expect(await count("jobs")).toBe(1);
  });

  it("duplicate_delivery_is_noop: the second post is 200 duplicate with no new row or job", async () => {
    const body = fixture("pull_request/opened.json");
    const first = await post("pull_request", body);
    const second = await post("pull_request", body, { delivery: first.delivery });
    expect(first.status).toBe(202);
    expect(second.status).toBe(200);
    expect(second.json).toEqual({ status: "duplicate" });
    expect(await count("webhook_deliveries")).toBe(1);
    expect(await count("jobs")).toBe(1);
  });

  it("every fixture replayed twice leaves the same delivery, job, repo and alias counts", async () => {
    const files = listFixtures();
    const ids = new Map<string, string>();
    const replay = async (): Promise<void> => {
      for (const f of files) {
        const delivery = ids.get(f.path) ?? deliveryId();
        ids.set(f.path, delivery);
        const r = await post(f.event, fixture(f.path), { delivery });
        expect([200, 202], f.path).toContain(r.status);
      }
    };
    await replay();
    const snapshot = async (): Promise<number[]> => [
      await count("webhook_deliveries"),
      await count("jobs"),
      await count("repos"),
      await count("repo_aliases"),
      await count("git_installations"),
    ];
    const first = await snapshot();
    await replay();
    expect(await snapshot()).toEqual(first);
    expect(first[0]).toBe(files.length);
  });

  it("a new delivery of the same installation event changes nothing (repos, installation, queued repo_sync)", async () => {
    await installAll();
    const before = await repoState();
    const again = await installAll();
    expect(again.status).toBe(202);
    expect(await repoState()).toEqual(before);
    expect(await count("git_installations")).toBe(1);
    expect(await count("repos")).toBe(3);
    expect(await count("jobs")).toBe(3);
  });
});

function listFixtures(): { path: string; event: string }[] {
  const out: { path: string; event: string }[] = [];
  for (const dir of readdirSync(FIXTURES)) {
    if (statSync(join(FIXTURES, dir)).isDirectory()) {
      for (const file of readdirSync(join(FIXTURES, dir))) {
        out.push({ path: `${dir}/${file}`, event: dir });
      }
    }
  }
  return out;
}

async function repoState(): Promise<Record<string, unknown>[]> {
  return rows(
    "SELECT id, org_id, installation_id, external_id, full_name, url_normalized, url_key, default_branch, private, archived, active FROM repos ORDER BY external_id",
  );
}

describe("dispatch (GH-007, GH-008, GH-039)", () => {
  const delivered = [
    ["pull_request/opened.json", "pull_request", "pr_upsert"],
    ["pull_request/edited.json", "pull_request", "pr_upsert"],
    ["pull_request/synchronize.json", "pull_request", "pr_upsert"],
    ["pull_request/closed_merged_beta.json", "pull_request", "pr_upsert"],
    ["pull_request_review/approved.json", "pull_request_review", "review_upsert"],
    ["pull_request_review/dismissed.json", "pull_request_review", "review_upsert"],
    ["pull_request_review_comment/created.json", "pull_request_review_comment", "review_comment_upsert"],
    ["pull_request_review_comment/reply.json", "pull_request_review_comment", "review_comment_upsert"],
    ["pull_request_review_thread/resolved.json", "pull_request_review_thread", "review_comment_upsert"],
    ["pull_request_review_thread/unresolved.json", "pull_request_review_thread", "review_comment_upsert"],
    ["check_suite/completed.json", "check_suite", "check_upsert"],
    ["check_run/completed_failure.json", "check_run", "check_upsert"],
    ["workflow_run/completed_attempt2.json", "workflow_run", "check_upsert"],
    ["deployment/created_production.json", "deployment", "deployment_upsert"],
    ["deployment_status/success_staging.json", "deployment_status", "deployment_upsert"],
    ["push/alpha_main.json", "push", "push_record"],
    ["push/alpha_tag_v1.json", "push", "push_record"],
  ] as const;

  it.each(delivered)(
    "%s (%s) enqueues %s with payload and dedupe key delivery:{id}",
    async (path, event, kind) => {
      const r = await post(event, fixture(path));
      expect(r.status).toBe(202);
      const j = await rows<{ kind: string; payload: unknown; dedupe_key: string; priority: number }>(
        "SELECT kind, payload, dedupe_key, priority FROM jobs",
      );
      expect(j).toEqual([
        {
          kind,
          payload: { delivery_id: r.delivery },
          dedupe_key: `delivery:${r.delivery}`,
          priority: kind === "push_record" ? 5 : 0,
        },
      ]);
    },
  );

  it("every pull_request, review, comment, check and deployment fixture maps as the 09 6.3 table says", async () => {
    const expected: Record<string, string> = {
      pull_request: "pr_upsert",
      pull_request_review: "review_upsert",
      pull_request_review_comment: "review_comment_upsert",
      pull_request_review_thread: "review_comment_upsert",
      check_suite: "check_upsert",
      check_run: "check_upsert",
      workflow_run: "check_upsert",
      deployment: "deployment_upsert",
      deployment_status: "deployment_upsert",
      push: "push_record",
    };
    for (const f of listFixtures().filter((x) => expected[x.event] !== undefined)) {
      await scratch.owner.query("TRUNCATE webhook_deliveries, jobs CASCADE");
      const r = await post(f.event, fixture(f.path));
      expect(r.status, f.path).toBe(202);
      const kinds = (await rows<{ kind: string }>("SELECT kind FROM jobs")).map((x) => x.kind);
      expect(kinds, f.path).toEqual([expected[f.event]]);
    }
  });

  it("organization, member and membership enqueue identity_sync {scope: all} with dedupe identity:all", async () => {
    const a = await post("organization", fixture("organization/member_added.json"));
    const b = await post("member", fixture("member/added.json"));
    const c = await post("membership", fixture("organization/member_added.json"));
    expect([a.status, b.status, c.status]).toEqual([202, 202, 202]);
    const j = await rows<{ kind: string; payload: unknown; dedupe_key: string }>(
      "SELECT kind, payload, dedupe_key FROM jobs",
    );
    expect(j).toEqual([{ kind: "identity_sync", payload: { scope: "all" }, dedupe_key: "identity:all" }]);
    expect(await count("webhook_deliveries")).toBe(3);
  });

  it("unknown_event_stored_without_job: star is stored, no job", async () => {
    const r = await post("star", fixture("star/created.json"));
    expect(r.status).toBe(202);
    expect(await count("webhook_deliveries")).toBe(1);
    expect(await count("jobs")).toBe(0);
  });

  it("ping_is_ok: 202, stored, no job, default org", async () => {
    const r = await post("ping", fixture("ping/default.json"));
    expect(r.status).toBe(202);
    expect(await rows("SELECT org_id, event, action FROM webhook_deliveries")).toEqual([
      { org_id: DEFAULT_ORG, event: "ping", action: null },
    ]);
    expect(await count("jobs")).toBe(0);
  });

  it("responds_without_calling_github: GITHUB_API_URL is a closed port and a push is 202 in under 1 s (GH-006)", async () => {
    const start = performance.now();
    const r = await post("push", fixture("push/alpha_main.json"));
    expect(performance.now() - start).toBeLessThan(1000);
    expect(r.status).toBe(202);
    expect(await count("pushes")).toBe(0);
    expect(await count("pull_requests")).toBe(0);
  });

  it("a pull_request delivery changes no pull_requests row; the pr_upsert job is queued (GH-006)", async () => {
    await post("pull_request", fixture("pull_request/opened.json"));
    expect(await count("pull_requests")).toBe(0);
    expect(await count("jobs")).toBe(1);
  });
});

describe("installation and repository events (GH-009, GH-013)", () => {
  it("installation_created_upserts_repos: 1 installation, 3 repos, 3 repo_sync jobs", async () => {
    const r = await installAll();
    expect(r.status).toBe(202);
    expect(
      await rows("SELECT org_id, provider, external_id, account_login, suspended_at FROM git_installations"),
    ).toEqual([
      {
        org_id: DEFAULT_ORG,
        provider: "github",
        external_id: "7001",
        account_login: "acme",
        suspended_at: null,
      },
    ]);
    const repos = await rows<{
      id: string;
      full_name: string;
      url_key: string;
      url_normalized: string;
      default_branch: string;
      external_id: string;
      org_id: string;
      private: boolean;
      active: boolean;
      installation_id: string;
    }>("SELECT * FROM repos ORDER BY external_id");
    expect(repos.map((x) => x.full_name)).toEqual(["acme/alpha", "acme/beta", "acme/gamma"]);
    for (const x of repos) {
      const url = normalizeRepoUrl(`https://github.com/${x.full_name}`);
      expect(x.url_normalized).toBe(url);
      expect(x.url_key).toBe(urlKey(url ?? ""));
      expect(x.default_branch).toBe("main");
      expect(x.org_id).toBe(DEFAULT_ORG);
      expect(x.active).toBe(true);
    }
    const inst = await rows<{ id: string }>("SELECT id FROM git_installations");
    expect(new Set(repos.map((x) => x.installation_id))).toEqual(new Set([inst[0]?.id]));
    const jobs = await rows<{ kind: string; payload: { repo_id: string }; dedupe_key: string }>(
      "SELECT kind, payload, dedupe_key FROM jobs",
    );
    expect(jobs).toHaveLength(3);
    expect(new Set(jobs.map((x) => x.kind))).toEqual(new Set(["repo_sync"]));
    expect(new Set(jobs.map((x) => x.payload.repo_id))).toEqual(new Set(repos.map((x) => x.id)));
    expect(jobs.every((x) => x.dedupe_key === `repo_sync:${x.payload.repo_id}`)).toBe(true);
  });

  it("installation_deleted_deactivates: repos inactive and suspended_at set; unsuspend brings it back", async () => {
    await installAll();
    const r = await post("installation", fixture("installation/deleted.json"));
    expect(r.status).toBe(202);
    expect((await rows<{ active: boolean }>("SELECT active FROM repos")).every((x) => !x.active)).toBe(true);
    const inst = await rows<{ suspended_at: Date }>("SELECT suspended_at FROM git_installations");
    expect(inst[0]?.suspended_at).toEqual(NOW);
    await post(
      "installation",
      fixture("installation/created.json", (d) => {
        d.action = "unsuspend";
      }),
    );
    expect((await rows<{ active: boolean }>("SELECT active FROM repos")).every((x) => x.active)).toBe(true);
    expect(
      (await rows<{ suspended_at: Date | null }>("SELECT suspended_at FROM git_installations"))[0]
        ?.suspended_at,
    ).toBeNull();
  });

  it("installation_repositories: removed deactivates, added reactivates and queues repo_sync", async () => {
    await installAll();
    await post("installation_repositories", fixture("installation_repositories/removed.json"));
    const gamma = async (): Promise<boolean> =>
      (await rows<{ active: boolean }>("SELECT active FROM repos WHERE full_name = 'acme/gamma'"))[0]
        ?.active ?? false;
    expect(await gamma()).toBe(false);
    expect(
      (await rows<{ active: boolean }>("SELECT active FROM repos WHERE full_name = 'acme/alpha'"))[0]?.active,
    ).toBe(true);
    await scratch.owner.query("TRUNCATE jobs");
    await post("installation_repositories", fixture("installation_repositories/added.json"));
    expect(await gamma()).toBe(true);
    expect(await rows<{ kind: string }>("SELECT kind FROM jobs")).toEqual([{ kind: "repo_sync" }]);
  });

  it("repository_archived_sets_flag: archived = true and repo_sync queued", async () => {
    await installAll();
    await scratch.owner.query("TRUNCATE jobs");
    const r = await post("repository", fixture("repository/archived.json"));
    expect(r.status).toBe(202);
    expect(await rows("SELECT archived, active FROM repos WHERE full_name = 'acme/alpha'")).toEqual([
      { archived: true, active: true },
    ]);
    expect(await count("jobs")).toBe(1);
  });

  it("repository_renamed_adds_alias: full_name updated and the old URL kept as a redirect alias", async () => {
    await installAll();
    const old = await rows<{ id: string }>("SELECT id FROM repos WHERE full_name = 'acme/alpha'");
    await scratch.owner.query(
      "UPDATE repos SET full_name = 'acme/alpha-old', url_normalized = 'https://github.com/acme/alpha-old', url_key = 'https://github.com/acme/alpha-old' WHERE full_name = 'acme/alpha'",
    );
    const r = await post("repository", fixture("repository/renamed.json"));
    expect(r.status).toBe(202);
    const repo = await rows<{ id: string; full_name: string; url_key: string }>(
      "SELECT id, full_name, url_key FROM repos WHERE external_id = '1001'",
    );
    expect(repo[0]?.full_name).toBe("acme/alpha");
    expect(repo[0]?.id).toBe(old[0]?.id);
    const alias = await rows<{ url_key: string; repo_id: string; source: string; org_id: string }>(
      "SELECT url_key, repo_id, source, org_id FROM repo_aliases",
    );
    expect(alias).toEqual([
      {
        url_key: urlKey(normalizeRepoUrl("https://github.com/acme/alpha-old") ?? ""),
        repo_id: old[0]?.id,
        source: "redirect",
        org_id: DEFAULT_ORG,
      },
    ]);
    // a redelivery under a new id adds no second alias
    await post("repository", fixture("repository/renamed.json"));
    expect(await count("repo_aliases")).toBe(1);
  });

  it("a repo deleted and recreated under the same name is tracked again: the stale row gives up its URL key", async () => {
    await installAll();
    await scratch.owner.query("TRUNCATE jobs");
    const r = await post(
      "installation_repositories",
      fixture("installation_repositories/added.json", (d) => {
        d.repositories_added = [
          { id: 2001, node_id: "R_2001", name: "alpha", full_name: "acme/alpha", private: true },
        ];
      }),
    );
    expect(r.status).toBe(202);
    const repos = await rows<{
      id: string;
      external_id: string;
      url_key: string;
      url_normalized: string;
      full_name: string;
      active: boolean;
    }>("SELECT id, external_id, url_key, url_normalized, full_name, active FROM repos ORDER BY external_id");
    expect(repos).toHaveLength(4);
    const fresh = repos.find((x) => x.external_id === "2001");
    expect(fresh).toMatchObject({
      url_key: "https://github.com/acme/alpha",
      url_normalized: "https://github.com/acme/alpha",
      full_name: "acme/alpha",
      active: true,
    });
    const stale = repos.find((x) => x.external_id === "1001");
    expect(stale?.url_key).toBe("https://github.com/acme/alpha#replaced-1001");
    expect(stale?.url_normalized).toBe("https://github.com/acme/alpha#replaced-1001");
    const queued = await rows<{ payload: { repo_id: string } }>(
      "SELECT payload FROM jobs WHERE kind = 'repo_sync'",
    );
    expect(queued.map((j) => j.payload.repo_id)).toEqual([fresh?.id]);
    // a redelivery under a new id changes nothing more
    await post(
      "installation_repositories",
      fixture("installation_repositories/added.json", (d) => {
        d.repositories_added = [
          { id: 2001, node_id: "R_2001", name: "alpha", full_name: "acme/alpha", private: true },
        ];
      }),
    );
    expect(await count("repos")).toBe(4);
  });

  it("a stale repo of another org gives up its URL key in its own org", async () => {
    const globex = await scratch.insertOrg("globex");
    await scratch.owner.query(
      "INSERT INTO repos (id, org_id, provider, external_id, full_name, url_normalized, url_key, active) VALUES ($1, $2, 'github', '9001', 'acme/alpha', 'https://github.com/acme/alpha', 'https://github.com/acme/alpha', false)",
      [newId(), globex],
    );
    const r = await installAll();
    expect(r.status).toBe(202);
    expect(await rows("SELECT org_id, external_id, url_key FROM repos ORDER BY external_id")).toEqual([
      { org_id: DEFAULT_ORG, external_id: "1001", url_key: "https://github.com/acme/alpha" },
      { org_id: DEFAULT_ORG, external_id: "1002", url_key: "https://github.com/acme/beta" },
      { org_id: DEFAULT_ORG, external_id: "1003", url_key: "https://github.com/acme/gamma" },
      { org_id: globex, external_id: "9001", url_key: "https://github.com/acme/alpha#replaced-9001" },
    ]);
    expect(await count("jobs")).toBe(3);
  });
});

describe("orgs (ORG-004, G34)", () => {
  async function secondOrg(installation: string): Promise<Uuid> {
    const org = await scratch.insertOrg("globex");
    await scratch.owner.query(
      "INSERT INTO git_installations (id, org_id, provider, external_id, account_login) VALUES ($1, $2, 'github', $3, 'globex')",
      [newId(), org, installation],
    );
    return org;
  }
  const asInstallation =
    (id: number) =>
    (d: Record<string, unknown>): void => {
      d.installation = { id, node_id: "x" };
    };

  it("an event of a known installation is stored and enqueued under that installation's org", async () => {
    const globex = await secondOrg("7002");
    const r = await post("pull_request", fixture("pull_request/opened.json", asInstallation(7002)));
    expect(r.status).toBe(202);
    expect(await rows("SELECT org_id FROM webhook_deliveries")).toEqual([{ org_id: globex }]);
    expect(await rows("SELECT org_id, kind FROM jobs")).toEqual([{ org_id: globex, kind: "pr_upsert" }]);
    await post("pull_request", fixture("pull_request/opened.json"));
    expect(await rows("SELECT org_id FROM webhook_deliveries ORDER BY org_id")).toHaveLength(2);
    expect((await rows("SELECT DISTINCT org_id FROM webhook_deliveries")).length).toBe(2);
  });

  it("an installation event for another org's installation writes that org's rows and never moves a repo", async () => {
    const globex = await secondOrg("7002");
    await installAll(); // alpha, beta, gamma in the default org
    const alphaInstallation = (
      await rows<{ installation_id: string }>("SELECT installation_id FROM repos WHERE external_id = '1001'")
    )[0]?.installation_id;
    const r = await post(
      "installation",
      fixture("installation/created.json", (d) => {
        d.installation = { ...asRecord(d.installation), id: 7002, account: { login: "globex", id: 901 } };
        d.repositories = [
          { id: 1001, node_id: "R_1001", name: "alpha", full_name: "acme/alpha", private: true },
          { id: 3001, node_id: "R_3001", name: "ops", full_name: "globex/ops", private: true },
        ];
      }),
    );
    expect(r.status).toBe(202);
    const after = await rows<{ org_id: string; full_name: string; installation_id: string | null }>(
      "SELECT org_id, full_name, installation_id FROM repos ORDER BY external_id",
    );
    const gInst = await rows<{ id: string }>("SELECT id FROM git_installations WHERE external_id = '7002'");
    expect(after.map((x) => [x.full_name, x.org_id])).toEqual([
      ["acme/alpha", DEFAULT_ORG],
      ["acme/beta", DEFAULT_ORG],
      ["acme/gamma", DEFAULT_ORG],
      ["globex/ops", globex],
    ]);
    // alpha keeps its own installation; globex's installation only owns its own repo
    const alpha = after.find((x) => x.full_name === "acme/alpha");
    expect(alpha?.installation_id).toBe(alphaInstallation);
    expect(after.find((x) => x.full_name === "globex/ops")?.installation_id).toBe(gInst[0]?.id);
    expect(await rows("SELECT org_id FROM git_installations ORDER BY external_id")).toEqual([
      { org_id: DEFAULT_ORG },
      { org_id: globex },
    ]);
    // repo_sync for alpha is queued in alpha's org, for ops in globex
    const jobs = await rows<{ org_id: string; payload: { repo_id: string } }>(
      "SELECT org_id, payload FROM jobs WHERE kind = 'repo_sync' ORDER BY created_at",
    );
    const repoOrg = new Map(
      (await rows<{ id: string; org_id: string }>("SELECT id, org_id FROM repos")).map((x) => [
        x.id,
        x.org_id,
      ]),
    );
    expect(jobs.every((j) => repoOrg.get(j.payload.repo_id) === j.org_id)).toBe(true);
  });

  it("an event of an unknown installation goes to the default org (stored and mapped like any other)", async () => {
    const r = await post("push", fixture("push/alpha_main.json", asInstallation(9999)));
    expect(r.status).toBe(202);
    expect(await rows("SELECT org_id FROM webhook_deliveries")).toEqual([{ org_id: DEFAULT_ORG }]);
    expect(await rows("SELECT org_id, kind FROM jobs")).toEqual([
      { org_id: DEFAULT_ORG, kind: "push_record" },
    ]);
  });

  it("a new installation.created lands in the default org (platform mapping comes later)", async () => {
    await scratch.insertOrg("globex");
    const r = await post(
      "installation",
      fixture("installation/created.json", (d) => {
        d.installation = { ...asRecord(d.installation), id: 7003 };
        d.repositories = [];
      }),
    );
    expect(r.status).toBe(202);
    expect(await rows("SELECT org_id, external_id FROM git_installations")).toEqual([
      { org_id: DEFAULT_ORG, external_id: "7003" },
    ]);
  });
});
