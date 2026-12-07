import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  UNIX_TEMPLATE,
  WINDOWS_TEMPLATE,
  installCommand,
  isInsecureOrigin,
  releaseVersion,
} from "../../src/lib/install";

const CLIENT_CONFIG = join(dirname(fileURLToPath(import.meta.url)), "../../../deploy/client-config");
const read = (rel: string): string => readFileSync(join(CLIENT_CONFIG, rel), "utf8");

const ORIGIN = "https://gitai.localtest.me";
const INPUT = { origin: ORIGIN, nonce: "nonce_AbC-123", version: "v1.7.7" };

/** render.py's substitution, with the computed one-line config. */
function renderLikePython(template: string, values: Record<string, string>): string {
  const config: unknown = JSON.parse(
    read("git-ai/config.json.tmpl").replace("{{API_BASE_URL}}", values.API_BASE_URL ?? ""),
  );
  const all: Record<string, string> = { ...values, GIT_AI_CONFIG_JSON_ONELINE: JSON.stringify(config) };
  return template.replace(/\{\{([A-Z0-9_]+)\}\}/g, (_m, name: string) => all[name] ?? "");
}

describe("install command", () => {
  // IDN-021 (the copies in lib/install.ts are the T20 templates)
  it("the embedded templates equal the T20 template files", () => {
    expect(UNIX_TEMPLATE).toBe(read("install/install-unix.sh.tmpl").trimEnd());
    expect(WINDOWS_TEMPLATE).toBe(read("install/install-windows.ps1.tmpl").trimEnd());
  });

  // IDN-021 (AC 2: INSTALL_NONCE=<nonce> and API_BASE=<PUBLIC_BASE_URL>)
  it("renders exactly what render.py renders from the template files", () => {
    const values = { API_BASE_URL: ORIGIN, NONCE: INPUT.nonce, PINNED_VERSION: "v1.7.7" };
    expect(installCommand("unix", INPUT)).toBe(
      renderLikePython(read("install/install-unix.sh.tmpl").trimEnd(), values),
    );
    expect(installCommand("windows", INPUT)).toBe(
      renderLikePython(read("install/install-windows.ps1.tmpl").trimEnd(), values),
    );
    expect(installCommand("unix", INPUT)).toContain(`INSTALL_NONCE=${INPUT.nonce} API_BASE=${ORIGIN}`);
  });

  // IDN-021 (without a version the command carries no GIT_AI_RELEASE_TAG)
  it("drops the tag assignment when the version is unknown", () => {
    for (const os of ["unix", "windows"] as const) {
      const command = installCommand(os, { ...INPUT, version: null });
      expect(command).not.toBeNull();
      expect(command).not.toContain("GIT_AI_RELEASE_TAG");
      expect(command).toContain(INPUT.nonce);
    }
  });

  // IDN-021 (render.py rejects any value outside its patterns; so does the page)
  it("returns no command for a value outside the patterns", () => {
    for (const bad of [
      { ...INPUT, nonce: "x'; rm -rf ~; '" },
      { ...INPUT, nonce: "" },
      { ...INPUT, origin: "https://evil.test/'; echo pwned; '" },
      { ...INPUT, origin: "ftp://gitai.test" },
      { ...INPUT, origin: "https://gitai.test/path" },
      { ...INPUT, version: "latest" },
      { ...INPUT, version: "v1.7.7'; id; '" },
    ]) {
      expect(installCommand("unix", bad)).toBeNull();
      expect(installCommand("windows", bad)).toBeNull();
    }
  });

  // IDN-021 (the CLI only talks HTTPS; the page warns about an http origin)
  it("flags an http origin", () => {
    expect(isInsecureOrigin("http://localhost:3000")).toBe(true);
    expect(isInsecureOrigin(ORIGIN)).toBe(false);
    expect(installCommand("unix", { ...INPUT, origin: "http://localhost:3000" })).toContain(
      "API_BASE=http://localhost:3000",
    );
  });

  // IDN-021 (05 section 9: GET /worker/releases)
  it("reads the version from the releases body", () => {
    expect(releaseVersion({ channels: { latest: { version: "v1.7.7" } } })).toBe("v1.7.7");
    expect(releaseVersion({ channels: { latest: { version: "1.7.7; id" } } })).toBeNull();
    expect(releaseVersion({ channels: {} })).toBeNull();
    expect(releaseVersion(null)).toBeNull();
    expect(releaseVersion("v1.7.7")).toBeNull();
  });
});
