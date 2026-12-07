// Owned by T20 (09 section 4.2, 10 F3, G27, TS12 item 2). The CLI's self-update endpoints and the helper downloads.
//
// Supply-chain rule: only the pinned release is ever offered, on every channel. The installer scripts are the
// vendored upstream release files served byte for byte (never decoded, never templated, nothing from the request
// reaches them); the bundle refuses to build when a script does not carry the pinned tag and embedded checksums.
// No handler contacts the network except the `downloads` blob container.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { AppError, type BlobStore, type Config } from "@gitai/core";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { defineRoute, type HttpReply } from "../route.js";
import type { AppState } from "../state.js";

/** The channels the CLI can be configured with (05 section 0 F1); all of them resolve to the pinned version. */
export const CHANNELS = ["latest", "next", "enterprise-latest", "enterprise-next"] as const;
/** The three files of `/worker/releases/{channel}/download/` (05 section 9). */
export const RELEASE_FILES = ["SHA256SUMS", "install.sh", "install.ps1"] as const;

type ReleaseFile = (typeof RELEASE_FILES)[number];

export interface ReleaseBundle {
  version: string;
  sums: Buffer;
  sums_sha: string;
  install_sh: Buffer;
  install_ps1: Buffer;
}

/** A plain release tag: the only shape that is ever served or put in a document. */
const TAG = /^v\d+\.\d+\.\d+$/;
const HEX64 = "[0-9a-f]{64}";

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

function bundleRefused(message: string): AppError {
  return AppError.coded(500, "internal", `release bundle refused: ${message}`);
}

/** What the CLI does with a tag (upstream upgrade.rs:276-282): strip `enterprise-`, `v`, and anything after `-` or `+`. */
export function semverFromTag(tag: string): string {
  const trimmed = tag
    .trim()
    .replace(/^(enterprise-)+/, "")
    .replace(/^v+/, "");
  return trimmed.split(/[-+]/)[0] ?? "";
}

/** The SHA-256 of each vendored script, recorded in `releases/SCRIPTS.sha256` (and `SOURCE.md`) when it was vendored. */
export interface ScriptHashes {
  install_sh: string;
  install_ps1: string;
}

/** Parses `releases/SCRIPTS.sha256`: exactly the lines `<64 hex>  install.sh` and `<64 hex>  install.ps1`. */
export function parseScriptHashes(content: string): ScriptHashes {
  const found = new Map<string, string>();
  for (const line of content.split("\n")) {
    const m = new RegExp(`^(${HEX64})  (install\\.sh|install\\.ps1)$`).exec(line.trimEnd());
    if (m?.[1] !== undefined && m[2] !== undefined) {
      found.set(m[2], m[1]);
    }
  }
  const install_sh = found.get("install.sh");
  const install_ps1 = found.get("install.ps1");
  if (install_sh === undefined || install_ps1 === undefined) {
    throw bundleRefused("SCRIPTS.sha256 does not list install.sh and install.ps1");
  }
  return { install_sh, install_ps1 };
}

/**
 * Builds the bundle once. Throws (startup fails) when a script is not the vendored one (its SHA-256 must equal the
 * recorded hash, so a script edited while keeping its pin line is refused), or not the pinned one: a wrong pairing
 * would make clients loop on upgrades, and a script with placeholders would install an unverified binary.
 */
export function buildBundle(
  version: string,
  install_sh: Buffer,
  install_ps1: Buffer,
  known: ScriptHashes,
): ReleaseBundle {
  if (!TAG.test(version)) {
    throw bundleRefused(`the pinned version is not a plain release tag like v1.2.3`);
  }
  if (sha256(install_sh) !== known.install_sh) {
    throw bundleRefused("install.sh does not match the hash in SCRIPTS.sha256");
  }
  if (sha256(install_ps1) !== known.install_ps1) {
    throw bundleRefused("install.ps1 does not match the hash in SCRIPTS.sha256");
  }
  const sh = install_sh.toString("latin1");
  const ps1 = install_ps1.toString("latin1");
  if (!sh.split("\n").includes(`PINNED_VERSION="${version}"`)) {
    throw bundleRefused(`install.sh does not pin ${version}`);
  }
  if (!ps1.split("\n").some((l) => l.trimEnd() === `$PinnedVersion = '${version}'`)) {
    throw bundleRefused(`install.ps1 does not pin ${version}`);
  }
  if (!new RegExp(`^EMBEDDED_CHECKSUMS="${HEX64}  git-ai-`, "m").test(sh)) {
    throw bundleRefused("install.sh has no embedded checksums");
  }
  if (!new RegExp(`^\\$EmbeddedChecksums = '${HEX64}  git-ai-`, "m").test(ps1)) {
    throw bundleRefused("install.ps1 has no embedded checksums");
  }
  const lines = [
    { name: "install.ps1", hash: sha256(install_ps1) },
    { name: "install.sh", hash: sha256(install_sh) },
  ].sort((a, b) => (a.name < b.name ? -1 : 1));
  const sums = Buffer.from(lines.map((l) => `${l.hash}  ${l.name}\n`).join(""), "utf8");
  return { version, sums, sums_sha: sha256(sums), install_sh, install_ps1 };
}

/** The version: `GITAI_PINNED_VERSION`, else the first line of `releases/PINNED_VERSION`. Bytes are read, never fetched. */
export async function loadBundle(
  config: Pick<Config, "client_config_dir" | "gitai_pinned_version">,
): Promise<ReleaseBundle> {
  const dir = join(config.client_config_dir, "releases");
  const [install_sh, install_ps1, recorded] = await Promise.all([
    readFile(join(dir, "install.sh")),
    readFile(join(dir, "install.ps1")),
    readFile(join(dir, "SCRIPTS.sha256"), "utf8"),
  ]);
  const configured = config.gitai_pinned_version;
  const version =
    configured !== null && configured !== ""
      ? configured
      : ((await readFile(join(dir, "PINNED_VERSION"), "utf8")).split("\n")[0] ?? "").trim();
  return buildBundle(version, install_sh, install_ps1, parseScriptHashes(recorded));
}

/** The channel list (CMP-004): the same version and checksum on every channel; key order is fixed. */
export function releasesDocument(bundle: ReleaseBundle): Buffer {
  const entry = { version: bundle.version, checksum: bundle.sums_sha };
  const channels = Object.fromEntries(CHANNELS.map((c) => [c, entry]));
  return Buffer.from(JSON.stringify({ channels }), "utf8");
}

const NO_CACHE = "no-cache";
const NOSNIFF = "nosniff";

export function releasesReply(bundle: ReleaseBundle): HttpReply<never> {
  return {
    status: 200,
    body: releasesDocument(bundle),
    headers: {
      "content-type": "application/json",
      "cache-control": NO_CACHE,
      "x-content-type-options": NOSNIFF,
    },
  };
}

function isChannel(s: string): boolean {
  return CHANNELS.some((c) => c === s);
}

function releaseFileName(s: string): ReleaseFile | null {
  return RELEASE_FILES.find((f) => f === s) ?? null;
}

/** CMP-005. An unknown channel or file is a 404 in the CLI error shape; a channel never changes what is served. */
export function releaseFileReply(bundle: ReleaseBundle, channel: string, file: string): HttpReply<never> {
  const name = releaseFileName(file);
  if (!isChannel(channel) || name === null) {
    throw AppError.notFound("not found");
  }
  const common = { "cache-control": NO_CACHE, "x-content-type-options": NOSNIFF };
  switch (name) {
    case "SHA256SUMS":
      return { status: 200, body: bundle.sums, headers: { ...common, "content-type": "text/plain" } };
    case "install.sh":
      return {
        status: 200,
        body: bundle.install_sh,
        headers: { ...common, "content-type": "text/x-shellscript" },
      };
    case "install.ps1":
      return { status: 200, body: bundle.install_ps1, headers: { ...common, "content-type": "text/plain" } };
  }
}

// ---- helper downloads (OTL-019, 09 section 10 G27) ---------------------------------------------------

/** A path segment that is a plain name: no `/`, `\`, `..` or control characters, checked before any Blob call. */
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const notFound = (): AppError => AppError.notFound("not found");

/** The `{hash, file}` lines of a `SHA256SUMS` blob; anything that is not `<64 hex>␣␣<name>` is ignored. */
function parseSums(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of text.split("\n")) {
    const m = new RegExp(`^(${HEX64})  (.+)$`).exec(line.trimEnd());
    if (m?.[1] !== undefined && m[2] !== undefined) {
      out.set(m[2], m[1]);
    }
  }
  return out;
}

export async function helperDownloadReply(
  blob: BlobStore,
  version: string,
  file: string,
): Promise<HttpReply<never>> {
  if (!SEGMENT.test(version) || version.includes("..") || !SEGMENT.test(file) || file.includes("..")) {
    throw notFound();
  }
  const read = async (name: string): Promise<Buffer> => {
    try {
      return Buffer.from(await blob.get(`gitai-otel-helper/${version}/${name}`));
    } catch (e) {
      throw e instanceof AppError && e.status === 404 ? notFound() : e;
    }
  };
  const sums = await read("SHA256SUMS");
  const listed = parseSums(sums.toString("utf8"));
  const expected = listed.get(file);
  if (file !== "SHA256SUMS" && expected === undefined) {
    throw notFound();
  }
  const body = file === "SHA256SUMS" ? sums : await read(file);
  if (expected !== undefined && sha256(body) !== expected) {
    // a corrupt or tampered upload is never served
    throw AppError.coded(500, "internal", "published file does not match its SHA256SUMS line");
  }
  return {
    status: 200,
    body,
    headers: {
      "content-type": file === "SHA256SUMS" ? "text/plain" : "application/octet-stream",
      "cache-control": "public, max-age=86400",
      "x-content-type-options": NOSNIFF,
    },
  };
}

// ---- wiring ----------------------------------------------------------------------------------------

const bundles = new WeakMap<AppState, Promise<ReleaseBundle>>();

function bundleFor(state: AppState): Promise<ReleaseBundle> {
  const existing = bundles.get(state);
  if (existing !== undefined) {
    return existing;
  }
  const loaded = loadBundle(state.config);
  bundles.set(state, loaded);
  return loaded;
}

const releaseParams = z.object({ channel: z.string(), file: z.string() });
const helperParams = z.object({ version: z.string(), file: z.string() });

export function routes(app: FastifyInstance, state: AppState): void {
  for (const url of ["/worker/releases", "/worker/releases/"]) {
    defineRoute(app, {
      method: "GET",
      url,
      errorShape: "cli",
      handler: async () => releasesReply(await bundleFor(state)),
    });
  }
  defineRoute(app, {
    method: "GET",
    url: "/worker/releases/:channel/download/:file",
    errorShape: "cli",
    schema: { params: releaseParams },
    handler: async (_ctx, { params }) =>
      releaseFileReply(await bundleFor(state), params.channel, params.file),
  });
  defineRoute(app, {
    method: "GET",
    url: "/downloads/gitai-otel-helper/:version/:file",
    errorShape: "cli",
    schema: { params: helperParams },
    handler: (ctx, { params }) =>
      helperDownloadReply(ctx.stores.blobContainer("downloads"), params.version, params.file),
  });
}

/** Builds the bundle at startup, so a wrong pairing of tag and scripts stops the api (a throw fails startup). */
export async function onStartup(state: AppState): Promise<void> {
  const bundle = await bundleFor(state);
  state.stores.log.info(
    { org_id: "platform", version: bundle.version, sums_sha: bundle.sums_sha },
    "release bundle ready",
  );
}
