// The one-line installs shown on `/install` (IDN-021). They are the templates of T20,
// deploy/client-config/install/install-unix.sh.tmpl and install-windows.ps1.tmpl, rendered with the rules of
// deploy/client-config/render.py: every value is checked against a strict pattern before it is substituted, and an
// invalid value gives no command. The web image is built from web/ alone, so the templates are copied here and
// tests/unit/install.test.ts fails when they drift from the files.

export const UNIX_TEMPLATE =
  "mkdir -p ~/.git-ai && printf '%s' '{{GIT_AI_CONFIG_JSON_ONELINE}}' > ~/.git-ai/config.json && curl -fsSL {{API_BASE_URL}}/worker/releases/latest/download/install.sh | GIT_AI_RELEASE_TAG={{PINNED_VERSION}} INSTALL_NONCE={{NONCE}} API_BASE={{API_BASE_URL}} bash";

export const WINDOWS_TEMPLATE =
  "New-Item -ItemType Directory -Force -Path \"$HOME\\.git-ai\" | Out-Null; Set-Content -Path \"$HOME\\.git-ai\\config.json\" -Encoding utf8 -Value '{{GIT_AI_CONFIG_JSON_ONELINE}}'; $env:GIT_AI_RELEASE_TAG = '{{PINNED_VERSION}}'; $env:INSTALL_NONCE = '{{NONCE}}'; $env:API_BASE = '{{API_BASE_URL}}'; irm {{API_BASE_URL}}/worker/releases/latest/download/install.ps1 | iex";

/** What the template carries when the release version is not known: the tag assignment is dropped. */
const TAG_UNIX = "GIT_AI_RELEASE_TAG={{PINNED_VERSION}} ";
const TAG_WINDOWS = "$env:GIT_AI_RELEASE_TAG = '{{PINNED_VERSION}}'; ";

export type InstallOs = "unix" | "windows";
export type InstallInput = {
  /** `window.location.origin`: the public address of this server. */
  origin: string;
  nonce: string;
  /** `GET /worker/releases` `channels.latest.version`, or null when it could not be read. */
  version: string | null;
};

// The patterns of render.py (API_BASE_URL without a path, NONCE, PINNED_VERSION). `http` is accepted here because the
// page can only show the address it is served from; `isInsecureOrigin` lets the page warn about it.
const ORIGIN = /^https?:\/\/[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?(?::[0-9]{1,5})?$/;
const NONCE = /^[A-Za-z0-9_-]{1,128}$/;
const VERSION = /^v[0-9]+\.[0-9]+\.[0-9]+$/;

export function isInsecureOrigin(origin: string): boolean {
  return origin.startsWith("http://");
}

/** The version in a `GET /worker/releases` body (`{"channels":{"latest":{"version":"v1.7.7"}}}`), or null. */
export function releaseVersion(body: unknown): string | null {
  if (typeof body !== "object" || body === null) {
    return null;
  }
  const channels: unknown = Reflect.get(body, "channels");
  const latest: unknown =
    typeof channels === "object" && channels !== null ? Reflect.get(channels, "latest") : null;
  const version: unknown =
    typeof latest === "object" && latest !== null ? Reflect.get(latest, "version") : null;
  return typeof version === "string" && VERSION.test(version) ? version : null;
}

/** The install command for `os`, or null when the address or the nonce has an unexpected format. */
export function installCommand(os: InstallOs, input: InstallInput): string | null {
  const { origin, nonce, version } = input;
  if (!ORIGIN.test(origin) || !NONCE.test(nonce) || (version !== null && !VERSION.test(version))) {
    return null;
  }
  const config = JSON.stringify({
    api_base_url: origin,
    notes_backend: { kind: "http" },
    update_channel: "latest",
    disable_version_checks: false,
    disable_auto_updates: false,
  });
  const values: Record<string, string> = {
    GIT_AI_CONFIG_JSON_ONELINE: config,
    API_BASE_URL: origin,
    NONCE: nonce,
    PINNED_VERSION: version ?? "",
  };
  let template = os === "unix" ? UNIX_TEMPLATE : WINDOWS_TEMPLATE;
  if (version === null) {
    template = template.replace(os === "unix" ? TAG_UNIX : TAG_WINDOWS, "");
  }
  return template.replace(/\{\{([A-Z0-9_]+)\}\}/g, (_match, name: string) => values[name] ?? "");
}
