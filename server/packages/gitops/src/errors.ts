export type GitErrorCode = "command" | "parse" | "io" | "timeout";

/** Credentials in URLs never reach messages, stderr, args or logs (09 section 5.5). */
export function redact(text: string): string {
  return text
    .replace(/x-access-token:[^\s/]+@/g, "x-access-token:***@")
    .replace(/([A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s/:@]+):[^\s/]+@/g, "$1:***@");
}

export interface GitErrorInit {
  stderr?: string;
  args?: string[];
  status?: number | null;
}

/** Every expected failure of this package (09 section 5.5; code values from the T07 task file). */
export class GitError extends Error {
  readonly code: GitErrorCode;
  readonly stderr: string;
  readonly args: string[];
  readonly status: number | null;

  constructor(code: GitErrorCode, message: string, init: GitErrorInit = {}) {
    super(redact(message));
    this.name = "GitError";
    this.code = code;
    this.stderr = redact(init.stderr ?? "");
    this.args = (init.args ?? []).map(redact);
    this.status = init.status ?? null;
  }

  static parse(message: string): GitError {
    return new GitError("parse", `parse error: ${message}`);
  }

  static command(args: string[], status: number | null, stderr: string): GitError {
    const shown = args.map(redact).join(" ");
    return new GitError("command", `git ${shown} failed with status ${String(status)}: ${stderr.trim()}`, {
      args,
      status,
      stderr,
    });
  }

  static timeout(args: string[]): GitError {
    return new GitError("timeout", `timeout running git ${args.map(redact).join(" ")}`, { args });
  }

  static io(message: string, args: string[] = []): GitError {
    return new GitError("io", `io: ${message}`, { args });
  }
}
