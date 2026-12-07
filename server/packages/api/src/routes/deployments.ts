// Owned by T38 (09 section 4.2). `POST /v1/deployments`: a CD pipeline says "this SHA is in production" (provider `api`,
// PRD-007, PRD-008). Keep `routes` and `onStartup` exported.
import { normalizeRepoUrl, urlKey } from "@gitai/compat";
import { AppError, db, jobs, newId, requireScope, settings, type Tx, type Uuid } from "@gitai/core";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { cliPrincipal, defineRoute, org } from "../route.js";

const PROVIDER = "api";
const DEFAULT_ENVIRONMENT = "production";

const body = z.object({
  repo: z.string().trim().min(1).max(500),
  sha: z
    .string()
    .regex(/^[0-9a-fA-F]{40}$/, "sha must be 40 hex characters")
    .transform((s) => s.toLowerCase()),
  environment: z.string().trim().min(1).max(100).default(DEFAULT_ENVIRONMENT),
  at: z
    .string()
    .refine((s) => !Number.isNaN(Date.parse(s)), "at must be an ISO 8601 timestamp")
    .optional(),
  id: z.string().min(1).max(200).optional(),
});

/** `owner/name` is a GitHub repo; anything else is a URL for `normalizeRepoUrl`. */
function repoKey(repo: string): string {
  const url = /^[^/\s:@]+\/[^/\s:@]+$/.test(repo) ? `https://github.com/${repo}` : repo;
  const normalized = normalizeRepoUrl(url);
  if (normalized === null) {
    throw AppError.invalidRequest("repo must be owner/name or a repository URL");
  }
  return urlKey(normalized);
}

async function findRepo(tx: Tx, org_id: Uuid, key: string): Promise<Uuid | null> {
  const repo = await tx
    .selectFrom("repos")
    .select("id")
    .where("org_id", "=", org_id)
    .where("url_key", "=", key)
    .executeTakeFirst();
  if (repo !== undefined) {
    return repo.id;
  }
  const alias = await tx
    .selectFrom("repo_aliases")
    .select("repo_id")
    .where("org_id", "=", org_id)
    .where("url_key", "=", key)
    .executeTakeFirst();
  return alias?.repo_id ?? null;
}

/** The provider that marks production for the repo: its own config row, else the org default, else GitHub deployments (T29's `effectiveProvider`, which lives in the worker package). */
async function activeProvider(tx: Tx, org_id: Uuid, repo_id: Uuid): Promise<string> {
  const row = await tx
    .selectFrom("repo_production_config")
    .select("provider")
    .where("org_id", "=", org_id)
    .where((eb) => eb.or([eb("repo_id", "=", repo_id), eb("repo_id", "is", null)]))
    .orderBy("repo_id", (ob) => ob.asc().nullsLast())
    .limit(1)
    .executeTakeFirst();
  return row?.provider ?? "github_deployments";
}

export function routes(app: FastifyInstance): void {
  defineRoute(app, {
    method: "POST",
    url: "/v1/deployments",
    errorShape: "api",
    schema: { body },
    handler: async (ctx, { body: input }) => {
      const p = await cliPrincipal(ctx);
      if (p.kind !== "service") {
        throw AppError.forbidden("a service API key is required");
      }
      requireScope(p, "deployments:write");
      const o = await org(ctx);
      const key = repoKey(input.repo);
      const now = ctx.stores.clock.now();
      const at = input.at === undefined ? now : new Date(input.at);
      const external_id = input.id ?? `${input.sha}:${input.environment}:${at.toISOString()}`;
      return db.withOrg(ctx.stores, o.org_id, async (tx) => {
        const repo_id = await findRepo(tx, o.org_id, key);
        if (repo_id === null) {
          throw AppError.notFound("repository not found");
        }
        const environments = await settings.value(
          tx,
          o.org_id,
          "production_environments",
          z.array(z.string()),
        );
        const wanted = input.environment.toLowerCase();
        const inserted = await tx
          .insertInto("deployments")
          .values({
            id: newId(),
            org_id: o.org_id,
            repo_id,
            provider: PROVIDER,
            external_id,
            sha: input.sha,
            ref: null,
            environment: input.environment,
            is_production: environments.some((e) => e.toLowerCase() === wanted),
            status: "success",
            created_at: now,
            succeeded_at: at,
          })
          .onConflict((oc) => oc.columns(["org_id", "provider", "external_id"]).doNothing())
          .returning("id")
          .executeTakeFirst();
        const deployment = await tx
          .selectFrom("deployments")
          .select(["id", "repo_id", "is_production"])
          .where("org_id", "=", o.org_id)
          .where("provider", "=", PROVIDER)
          .where("external_id", "=", external_id)
          .executeTakeFirstOrThrow();
        if (deployment.repo_id !== repo_id) {
          throw AppError.conflict("this deployment id belongs to another repository");
        }
        // only the configured provider marks (PRD-002); the job checks again, and a repeat is a no-op (dedupe key)
        const marking =
          deployment.is_production && (await activeProvider(tx, o.org_id, repo_id)) === PROVIDER;
        if (marking) {
          await jobs.enqueue(tx, o.org_id, jobs.newJob.productionMark(repo_id, deployment.id), now);
        }
        return {
          status: inserted === undefined ? 200 : 201,
          body: { deployment_id: deployment.id, status: "accepted", marking },
        };
      });
    },
  });
}

export function onStartup(): Promise<void> {
  return Promise.resolve();
}
