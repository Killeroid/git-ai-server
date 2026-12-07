import { pino, type DestinationStream, type Logger } from "pino";

/** Top-level fields and the same names one level down (09 section 10.8 TS9). */
const REDACT_PATHS = [
  "authorization",
  "cookie",
  '["x-api-key"]',
  "token",
  "secret",
  "password",
  "raw_json",
  "body",
  "*.authorization",
  "*.cookie",
  '*["x-api-key"]',
  "*.token",
  "*.secret",
  "*.password",
  "*.raw_json",
  "*.body",
  // Request headers logged as `req.headers` or `headers`.
  "headers.authorization",
  "headers.cookie",
  'headers["x-api-key"]',
  "*.headers.authorization",
  "*.headers.cookie",
  '*.headers["x-api-key"]',
];

let current: Logger | null = null;

/**
 * A JSON pino logger with `service` on every line, ISO timestamps and secrets censored as `"***"`.
 * Callers create child loggers carrying `org_id` and `request_id` or `job_id` (09 section 9 item 5).
 * `destination` is for tests; the default is stdout.
 */
export function createLogger(service: string, level: string, destination?: DestinationStream): Logger {
  const options = {
    level,
    base: { service },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: { paths: REDACT_PATHS, censor: "***" },
  };
  current = destination === undefined ? pino(options) : pino(options, destination);
  return current;
}

/** The logger last created, or a default `info` logger. */
export function getLogger(): Logger {
  return current ?? createLogger("gitai", "info");
}
