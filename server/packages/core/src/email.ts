// Owned by T48 (09 section 10 G35 item 10, TS31 item 5, IDN-047). Plain-text email over SMTP with `nodemailer`, from `SMTP_URL`
// and `EMAIL_FROM`. TLS certificates are verified. STARTTLS is used whenever the relay offers it and is required when
// `APP_ENV=prod`, with `smtps://` (TLS from the first byte) and whenever the URL carries credentials, so a password never
// crosses an unencrypted connection. Without `SMTP_URL` and `EMAIL_FROM`, `send` skips the message with a log line (codes
// cannot be enabled then: `configured()`). It logs the subject and the recipient's domain only, never the body (it carries
// sign-in codes), the address or the relay's own text (which can quote an address).
import { createTransport, type Transporter } from "nodemailer";
import type SMTPTransport from "nodemailer/lib/smtp-transport/index.js";
import type { Config } from "./config.js";
import { AppError } from "./error.js";
import { getLogger } from "./telemetry.js";

const CONNECTION_TIMEOUT_MS = 10_000;
const GREETING_TIMEOUT_MS = 10_000;
const SOCKET_TIMEOUT_MS = 30_000;
const DEADLINE_MS = 30_000;
const MAX_SUBJECT = 200;
/** One plain address: no spaces, commas, semicolons, parentheses, angle brackets or quotes, one `@`, a host-looking domain. */
const ADDRESS = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;
const FQDN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

interface Settings {
  transport: Transporter;
  from: string;
  /** one deadline for a whole send */
  deadline_ms: number;
}

let current: Settings | null = null;

/**
 * Builds the transport from the parsed config; `connectStores` calls it once at startup. A malformed value must not stop every
 * package: email is then logged as not configured (409 `email_not_configured`).
 */
export function configure(
  config: Pick<Config, "smtp_url" | "email_from" | "app_env"> & {
    public_base_url?: string;
    /** tests only: a certificate authority to trust, and a shorter deadline */
    tls_ca?: string;
    deadline_ms?: number;
  },
): void {
  current = null;
  if (config.smtp_url === null || config.email_from === null) {
    return;
  }
  let url: URL;
  let user: string | null;
  let password: string | null;
  try {
    url = new URL(config.smtp_url.reveal());
    // the credentials are percent-decoded here too: a bad escape is a malformed URL, not a crash
    user = url.username === "" ? null : decodeURIComponent(url.username);
    password = url.password === "" ? null : decodeURIComponent(url.password);
  } catch {
    getLogger().error({ setting: "SMTP_URL" }, "SMTP_URL is malformed: email is not configured");
    return;
  }
  if ((url.protocol !== "smtp:" && url.protocol !== "smtps:") || url.hostname === "") {
    getLogger().error(
      { setting: "SMTP_URL" },
      "SMTP_URL must be smtp:// or smtps:// with a host: email is not configured",
    );
    return;
  }
  if (!ADDRESS.test(config.email_from)) {
    getLogger().error(
      { setting: "EMAIL_FROM" },
      "EMAIL_FROM must be one plain address: email is not configured",
    );
    return;
  }
  let name = "gitai.localhost"; // what EHLO announces
  try {
    const host = new URL(config.public_base_url ?? "").hostname.toLowerCase();
    name = FQDN.test(host) ? host : name;
  } catch {
    // keep the default
  }
  const implicit_tls = url.protocol === "smtps:";
  const credentials = user !== null && password !== null;
  const options: SMTPTransport.Options = {
    host: url.hostname,
    port: url.port === "" ? (implicit_tls ? 465 : 587) : Number(url.port),
    secure: implicit_tls,
    requireTLS: config.app_env === "prod" || implicit_tls || credentials,
    name,
    ...(user !== null && password !== null ? { auth: { user, pass: password } } : {}),
    tls: { rejectUnauthorized: true, ...(config.tls_ca === undefined ? {} : { ca: config.tls_ca }) },
    connectionTimeout: CONNECTION_TIMEOUT_MS,
    greetingTimeout: GREETING_TIMEOUT_MS,
    socketTimeout: SOCKET_TIMEOUT_MS,
    logger: false,
    debug: false,
  };
  current = {
    from: config.email_from,
    deadline_ms: config.deadline_ms ?? DEADLINE_MS,
    transport: createTransport(options),
  };
}

/** True when `SMTP_URL` and `EMAIL_FROM` are set: email codes can be enabled only then (409 `email_not_configured`). */
export function configured(): boolean {
  return current !== null;
}

/** A short, safe reason for the log: nodemailer's error code or the relay's status, never its text. */
function reasonOf(e: unknown): string {
  if (typeof e === "object" && e !== null) {
    const code: unknown = Reflect.get(e, "code");
    const status: unknown = Reflect.get(e, "responseCode");
    return [typeof code === "string" ? code : null, typeof status === "number" ? String(status) : null]
      .filter((x) => x !== null)
      .join(" ");
  }
  return "unexpected";
}

/**
 * Sends one plain-text message. Resolves without sending (and logs it) when email is not configured; throws `AppError` when
 * the relay refuses or cannot be reached, so the caller decides whether that matters (a join request does not).
 */
export async function send(to: string, subject: string, text: string): Promise<void> {
  const log = getLogger();
  const s = current;
  if (s === null) {
    log.info({ subject }, "email not sent: SMTP_URL is not set");
    return;
  }
  if (!ADDRESS.test(to) || /[\r\n]/.test(subject) || subject.length > MAX_SUBJECT) {
    throw AppError.invalidRequest("invalid email address or subject");
  }
  const to_domain = to.slice(to.lastIndexOf("@") + 1);
  let timer: NodeJS.Timeout | undefined;
  try {
    // nodemailer's own timeouts bound each step; this bounds the whole send (a relay that stalls after its greeting)
    await Promise.race([
      s.transport.sendMail({ from: s.from, to, subject, text }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          s.transport.close();
          reject(Object.assign(new Error("deadline"), { code: "EDEADLINE" }));
        }, s.deadline_ms);
      }),
    ]);
  } catch (e) {
    log.warn({ subject, to_domain, reason: reasonOf(e) }, "email delivery failed");
    throw AppError.internal("email delivery failed");
  } finally {
    clearTimeout(timer);
  }
  log.info({ subject, to_domain }, "email sent");
}
