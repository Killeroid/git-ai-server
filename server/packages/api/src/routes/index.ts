// Owned by T08. Later tasks add single registration lines (09 section 10 A4).
import type { FastifyInstance } from "fastify";
import type { AppState } from "../state.js";
import * as health from "./health.js";
import * as test_support from "./test_support.js";
import * as web_auth from "./web_auth.js";
import * as auth_email from "./auth_email.js";
import * as oauth from "./oauth.js";
import * as api_keys from "./api_keys.js";
import * as notes from "./notes.js";
import * as metrics from "./metrics.js";
import * as raw_replay from "./raw_replay.js";
import * as transcripts from "./transcripts.js";
import * as otel_token from "./otel_token.js";
import * as otlp_proxy from "./otlp_proxy.js";
import * as releases from "./releases.js";
import * as cas from "./cas.js";
import * as github_hooks from "./github_hooks.js";
import * as github_link from "./github_link.js";
import * as coverage from "./coverage.js";
import * as cube from "./cube.js";
import * as dashboard from "./dashboard.js";
import * as exportCsv from "./export.js";
import * as deployments from "./deployments.js";
import * as admin from "./admin.js";
import * as budgets from "./budgets.js";
import * as directory_admin from "./directory_admin.js";
import * as erasure from "./erasure.js";
import * as platform from "./platform.js";
import * as person_access from "./person_access.js";

/** Every route module, in the order of T08's route table; each exports `routes` and `onStartup`. */
const modules: {
  routes: (app: FastifyInstance, state: AppState) => void;
  onStartup: (state: AppState) => Promise<void>;
}[] = [
  health,
  test_support,
  web_auth,
  auth_email,
  oauth,
  api_keys,
  notes,
  metrics,
  raw_replay,
  transcripts,
  otel_token,
  otlp_proxy,
  releases,
  cas,
  github_hooks,
  github_link,
  coverage,
  cube,
  dashboard,
  exportCsv,
  deployments,
  admin,
  budgets,
  directory_admin,
  erasure,
  platform,
  person_access,
];

export function registerRoutes(app: FastifyInstance, state: AppState): void {
  for (const m of modules) {
    m.routes(app, state);
  }
}

/** Awaits every module's startup work in order; a rejection fails startup. */
export async function onStartupAll(state: AppState): Promise<void> {
  for (const m of modules) {
    await m.onStartup(state);
  }
}
