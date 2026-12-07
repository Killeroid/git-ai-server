// Owned by T48. Unit tests of `email.send` and `email.configured` (09 section 10 G35 item 10, IDN-047): a scripted SMTP
// server on the loopback interface stands in for the relay; nothing leaves the machine.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import { Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Secret } from "./config.js";
import * as email from "./email.js";
import { AppError } from "./error.js";
import { createLogger } from "./telemetry.js";

interface Script {
  /** reply to RCPT TO (default 250) */
  rcpt?: string;
  /** advertise AUTH PLAIN */
  auth?: boolean;
  starttls?: boolean;
  /** greet, then say nothing at all */
  stall?: boolean;
  /** speak TLS from the first byte (smtps) with this key and certificate */
  tls?: { key: string; cert: string };
}

interface Fake {
  port: number;
  /** every line the client sent, the DATA block as one entry */
  lines: string[];
  close(): Promise<void>;
}

async function fakeSmtp(script: Script = {}): Promise<Fake> {
  const lines: string[] = [];
  const sockets = new Set<net.Socket>();
  const onSocket = (socket: net.Socket): void => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    socket.write("220 fake ESMTP\r\n");
    if (script.stall === true) {
      return;
    }
    let buffer = "";
    let data: string[] | null = null;
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      for (;;) {
        const at = buffer.indexOf("\r\n");
        if (at === -1) {
          return;
        }
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 2);
        if (data !== null) {
          if (line === ".") {
            lines.push(data.join("\n"));
            data = null;
            socket.write("250 queued\r\n");
          } else {
            data.push(line);
          }
          continue;
        }
        lines.push(line);
        const verb = line.slice(0, 4).toUpperCase();
        if (verb === "EHLO") {
          const caps = ["250-fake", ...(script.auth === true ? ["250-AUTH PLAIN LOGIN"] : [])];
          if (script.starttls === true) {
            caps.push("250-STARTTLS");
          }
          socket.write(`${caps.join("\r\n")}\r\n250 8BITMIME\r\n`);
        } else if (verb === "AUTH") {
          socket.write("235 ok\r\n");
        } else if (verb === "MAIL") {
          socket.write("250 ok\r\n");
        } else if (verb === "RCPT") {
          socket.write(`${script.rcpt ?? "250 ok"}\r\n`);
        } else if (verb === "DATA") {
          data = [];
          socket.write("354 go\r\n");
        } else if (verb === "QUIT") {
          socket.end("221 bye\r\n");
        } else {
          socket.write("502 no\r\n");
        }
      }
    });
  };
  const server =
    script.tls === undefined ? net.createServer(onSocket) : tls.createServer(script.tls, onSocket);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return {
    port,
    lines,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) {
          s.destroy();
        }
        server.close(() => {
          resolve();
        });
      }),
  };
}

function configure(
  port: number,
  over: {
    app_env?: "dev" | "test" | "prod";
    user?: string;
    secure?: boolean;
    ca?: string;
    deadline_ms?: number;
  } = {},
): void {
  const auth = over.user === undefined ? "" : `${over.user}@`;
  email.configure({
    ...(over.ca === undefined ? {} : { tls_ca: over.ca }),
    ...(over.deadline_ms === undefined ? {} : { deadline_ms: over.deadline_ms }),
    smtp_url: new Secret(`${over.secure === true ? "smtps" : "smtp"}://${auth}127.0.0.1:${String(port)}`),
    email_from: "gitai@example.test",
    app_env: over.app_env ?? "test",
    public_base_url: "https://gitai.example.test",
  });
}

let logged = "";
beforeEach(() => {
  logged = "";
  createLogger(
    "test",
    "debug",
    new Writable({
      write(chunk: Buffer, _enc, done) {
        logged += chunk.toString("utf8");
        done();
      },
    }),
  );
});

let fake: Fake | null = null;
afterEach(async () => {
  await fake?.close();
  fake = null;
  email.configure({ smtp_url: null, email_from: null, app_env: "test" });
});

describe("email.send", () => {
  // IDN-047
  it("configured_is_false_without_smtp_url", async () => {
    email.configure({ smtp_url: null, email_from: null, app_env: "test" });
    expect(email.configured()).toBe(false);
    // notifications are skipped with a log line (09 section 10 G35 item 10): no throw
    await expect(email.send("a@example.test", "Hello", "body text")).resolves.toBeUndefined();
    expect(logged).toContain("email not sent");
    expect(logged).not.toContain("body text");
  });

  // IDN-047
  it("delivers_one_plain_text_message", async () => {
    fake = await fakeSmtp();
    configure(fake.port);
    expect(email.configured()).toBe(true);
    await email.send("alice@example.test", "Your code", "Your code is 123456.\nIt expires soon.");
    const sent = fake.lines.join("\n");
    expect(sent).toContain("MAIL FROM:<gitai@example.test>");
    expect(sent).toContain("RCPT TO:<alice@example.test>");
    expect(sent).toContain("Subject: Your code");
    expect(sent).toContain("Content-Type: text/plain; charset=utf-8");
    const block = fake.lines.find((l) => l.includes("Subject:")) ?? "";
    expect(block.split("\n\n").slice(1).join("\n\n")).toBe("Your code is 123456.\nIt expires soon.");
  });

  // IDN-047: the body and the code never reach a log line
  it("never_logs_the_body", async () => {
    fake = await fakeSmtp();
    configure(fake.port);
    await email.send("alice@example.test", "Your code", "Your code is 987654.");
    expect(logged).not.toContain("987654");
    expect(logged).not.toContain("Your code is");
    fake.lines.length = 0;
    await fake.close();
    fake = null;
    await expect(
      email.send("alice@example.test", "Your code", "Your code is 987654."),
    ).rejects.toBeInstanceOf(AppError);
    expect(logged).not.toContain("987654");
  });

  // IDN-047: a password never crosses an unencrypted connection: with credentials in the URL TLS is required
  it("credentials_are_never_sent_without_tls", async () => {
    fake = await fakeSmtp({ auth: true, starttls: false });
    configure(fake.port, { user: "user:p%40ss" });
    await expect(email.send("alice@example.test", "Hi", "text")).rejects.toBeInstanceOf(AppError);
    expect(fake.lines.some((l) => /^(AUTH|MAIL|RCPT|DATA)/.test(l))).toBe(false);
    expect(logged).not.toContain("p@ss");
  });

  // IDN-047: a relay that offers STARTTLS but cannot complete it is not used in the clear when TLS is required
  it("a_failed_starttls_sends_nothing", async () => {
    fake = await fakeSmtp({ starttls: true });
    configure(fake.port, { app_env: "prod" });
    await expect(email.send("alice@example.test", "Hi", "text")).rejects.toBeInstanceOf(AppError);
    expect(fake.lines.some((l) => /^(MAIL|RCPT|DATA)/.test(l))).toBe(false);
  });

  // IDN-047: a refused recipient is an AppError, the caller decides what to do
  it("a_refused_recipient_throws_AppError", async () => {
    fake = await fakeSmtp({ rcpt: "550 no such user" });
    configure(fake.port);
    await expect(email.send("nobody@example.test", "Hi", "text")).rejects.toBeInstanceOf(AppError);
  });

  // IDN-047
  it("header_injection_is_refused_before_connecting", async () => {
    fake = await fakeSmtp();
    configure(fake.port);
    await expect(email.send("a@example.test\r\nBcc: x@example.test", "Hi", "t")).rejects.toBeInstanceOf(
      AppError,
    );
    await expect(email.send("a@example.test", "Hi\r\nBcc: x@example.test", "t")).rejects.toBeInstanceOf(
      AppError,
    );
    expect(fake.lines).toHaveLength(0);
  });

  // IDN-047: production needs STARTTLS; a relay that does not offer it is refused
  it("prod_requires_starttls", async () => {
    fake = await fakeSmtp({ starttls: false });
    configure(fake.port, { app_env: "prod" });
    await expect(email.send("a@example.test", "Hi", "t")).rejects.toBeInstanceOf(AppError);
    expect(fake.lines.some((l) => l.startsWith("MAIL"))).toBe(false);
  });
  // F10: a malformed SMTP_URL or EMAIL_FROM never throws at startup; email is simply not configured
  it("malformed_settings_leave_email_unconfigured", () => {
    const base = { app_env: "test" as const };
    expect(() => {
      email.configure({ ...base, smtp_url: new Secret("not a url"), email_from: "gitai@example.test" });
    }).not.toThrow();
    expect(email.configured()).toBe(false);
    email.configure({
      ...base,
      smtp_url: new Secret("http://relay.example.test"),
      email_from: "gitai@example.test",
    });
    expect(email.configured()).toBe(false);
    for (const from of [
      "Gitai <gitai@example.test>",
      "a@example.test, b@example.test",
      "gitai@example.test\r\nBcc: x@y.test",
      "nobody",
    ]) {
      email.configure({ ...base, smtp_url: new Secret("smtp://127.0.0.1:2525"), email_from: from });
      expect(email.configured(), from).toBe(false);
    }
    expect(logged).not.toContain("relay.example.test");
  });

  // F13: one strict address as the recipient
  it("recipient_must_be_one_plain_address", async () => {
    fake = await fakeSmtp();
    configure(fake.port);
    for (const to of [
      "a@example.test, b@example.test",
      "a b@example.test",
      "a@example.test;b@example.test",
      "<a@example.test>",
      "(c)a@example.test",
      "a@@example.test",
      "a@",
    ]) {
      await expect(email.send(to, "Hi", "t"), to).rejects.toBeInstanceOf(AppError);
    }
    expect(fake.lines).toHaveLength(0);
  });

  // F13: a 251 or 252 answer to RCPT is an acceptance; the host name of the public URL is announced; a non-ASCII subject is encoded
  it("accepts_251_252_announces_the_host_and_encodes_the_subject", async () => {
    fake = await fakeSmtp({ rcpt: "251 will forward" });
    configure(fake.port);
    await email.send("alice@example.test", "Zugangscode für Ihre Anmeldung", "text");
    expect(fake.lines[0]).toBe("EHLO gitai.example.test");
    const block = fake.lines.find((l) => l.includes("Subject:")) ?? "";
    expect(block).toContain("=?UTF-8?");
    // eslint-disable-next-line no-control-regex -- the header block must be plain ASCII
    expect(/^[\x00-\x7f]*$/.test(block)).toBe(true);
    await fake.close();
    fake = await fakeSmtp({ rcpt: "252 cannot verify" });
    configure(fake.port);
    await expect(email.send("alice@example.test", "Hi", "text")).resolves.toBeUndefined();
  });
  // R1: a malformed percent escape in the credentials is a malformed URL like any other
  it("malformed_credentials_leave_email_unconfigured", () => {
    expect(() => {
      email.configure({
        smtp_url: new Secret("smtp://us%zz:p@127.0.0.1:2525"),
        email_from: "gitai@example.test",
        app_env: "test",
      });
    }).not.toThrow();
    expect(email.configured()).toBe(false);
    expect(logged).toContain("malformed");
    expect(logged).not.toContain("us%zz");
  });

  // R2: a relay that says nothing after its greeting cannot hold a send for ever
  it("a_stalled_relay_ends_at_the_deadline", async () => {
    fake = await fakeSmtp({ stall: true });
    configure(fake.port, { deadline_ms: 300 });
    const started = performance.now();
    await expect(email.send("alice@example.test", "Hi", "text")).rejects.toBeInstanceOf(AppError);
    expect(performance.now() - started).toBeLessThan(5000);
  });

  // R7: with credentials the AUTH exchange succeeds over TLS (a relay with a throw-away certificate that the test trusts)
  describe("over TLS", () => {
    let dir = "";
    let key = "";
    let cert = "";
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "t48-tls-"));
      execFileSync(
        "openssl",
        [
          "req",
          "-x509",
          "-newkey",
          "rsa:2048",
          "-nodes",
          "-days",
          "1",
          "-keyout",
          join(dir, "k.pem"),
          "-out",
          join(dir, "c.pem"),
          "-subj",
          "/CN=127.0.0.1",
          "-addext",
          "subjectAltName=IP:127.0.0.1",
        ],
        { stdio: "ignore" },
      );
      key = readFileSync(join(dir, "k.pem"), "utf8");
      cert = readFileSync(join(dir, "c.pem"), "utf8");
    });
    afterEach(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    it("auth_succeeds_over_tls_with_the_url_credentials", async () => {
      fake = await fakeSmtp({ auth: true, tls: { key, cert } });
      configure(fake.port, { secure: true, user: "user:p%40ss", ca: cert });
      await email.send("alice@example.test", "Hi", "Your code is 123456.");
      const auth = fake.lines.find((l) => l.startsWith("AUTH PLAIN"));
      expect(Buffer.from((auth ?? "").slice("AUTH PLAIN ".length), "base64").toString("utf8")).toBe(
        "\u0000user\u0000p@ss",
      );
      expect(fake.lines.some((l) => l.startsWith("MAIL FROM:<gitai@example.test>"))).toBe(true);
      expect(logged).not.toContain("p@ss");
    });

    it("an untrusted certificate is refused and nothing is sent", async () => {
      fake = await fakeSmtp({ auth: true, tls: { key, cert } });
      configure(fake.port, { secure: true, user: "user:p%40ss" }); // no `ca`: the certificate is not trusted
      await expect(email.send("alice@example.test", "Hi", "text")).rejects.toBeInstanceOf(AppError);
      expect(fake.lines.some((l) => /^(AUTH|MAIL|RCPT|DATA)/.test(l))).toBe(false);
    });
  });
});
