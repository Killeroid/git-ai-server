// T48 test helper: an SMTP sink on the loopback interface that records the messages the api sends, so a test reads the
// sign-in code the way a person would (09 section 10 G35 item 10). Fake data only.
import net from "node:net";
import { AppError } from "@gitai/core";

export interface Mail {
  to: string;
  subject: string;
  text: string;
}

export interface Sink {
  port: number;
  mails: Mail[];
  /** the messages to `address`, newest last */
  to(address: string): Mail[];
  /** The six-digit code in the `nth` (default first) message to `address`, waiting for the (asynchronous) send. */
  code(address: string, nth?: number): Promise<string>;
  /** Waits until `n` messages to `address` have arrived. */
  waitFor(address: string, n: number): Promise<Mail[]>;
  close(): Promise<void>;
}

/** The text of a message as nodemailer writes it: 7bit, quoted-printable or base64 by its Content-Transfer-Encoding. */
function decode(raw: string): Mail {
  const [head = "", ...rest] = raw.split("\n\n");
  const unfolded = head.replace(/\n[ \t]+/g, " ");
  const subject = /^Subject: (.*)$/m.exec(unfolded)?.[1] ?? "";
  const encoding = /^Content-Transfer-Encoding: (\S+)$/im.exec(unfolded)?.[1]?.toLowerCase() ?? "7bit";
  const body = rest.join("\n\n");
  let text = body;
  if (encoding === "base64") {
    text = Buffer.from(body.replace(/\s+/g, ""), "base64").toString("utf8");
  } else if (encoding === "quoted-printable") {
    text = Buffer.from(
      body
        .replace(/=\n/g, "")
        .replace(/=([0-9A-F]{2})/gi, (_m, h: string) => String.fromCharCode(parseInt(h, 16))),
      "latin1",
    ).toString("utf8");
  }
  return { to: "", subject, text };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export async function startSink(): Promise<Sink> {
  const mails: Mail[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    socket.write("220 sink ESMTP\r\n");
    let buffer = "";
    let rcpt = "";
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
            mails.push({ ...decode(data.join("\n")), to: rcpt });
            data = null;
            socket.write("250 queued\r\n");
          } else {
            data.push(line);
          }
          continue;
        }
        const verb = line.slice(0, 4).toUpperCase();
        if (verb === "EHLO") {
          socket.write("250-sink\r\n250 8BITMIME\r\n");
        } else if (verb === "RCPT") {
          rcpt = /<([^>]*)>/.exec(line)?.[1] ?? "";
          socket.write("250 ok\r\n");
        } else if (verb === "DATA") {
          data = [];
          socket.write("354 go\r\n");
        } else if (verb === "QUIT") {
          socket.end("221 bye\r\n");
        } else {
          socket.write("250 ok\r\n");
        }
      }
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  const to = (a: string): Mail[] => mails.filter((m) => m.to.toLowerCase() === a.toLowerCase());
  const waitFor = async (a: string, n: number): Promise<Mail[]> => {
    for (let i = 0; i < 100; i += 1) {
      if (to(a).length >= n) {
        return to(a);
      }
      await sleep(50);
    }
    throw AppError.internal(`expected ${String(n)} messages to ${a}, got ${String(to(a).length)}`);
  };
  return {
    port,
    mails,
    to,
    waitFor,
    async code(a: string, nth = 1): Promise<string> {
      const all = await waitFor(a, nth);
      const match = /\b(\d{6})\b/.exec(all[nth - 1]?.text ?? "");
      if (match?.[1] === undefined) {
        throw AppError.internal(`no code in the message to ${a}`);
      }
      return match[1];
    },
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
