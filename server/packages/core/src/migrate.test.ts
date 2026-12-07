import { readdirSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { testConfig } from "../test/fixtures.js";
import {
  chVarsFromConfig,
  loadMigrations,
  maskSecrets,
  renderClickhouse,
  renderPlaceholders,
  slugFromName,
  splitStatements,
  type ChVars,
  type MigrationFile,
} from "./migrate.js";

/** A config whose schema owner differs from the logins under test (loadConfig insists on three different logins). */
function config(overrides: Record<string, string | undefined>): ReturnType<typeof testConfig> {
  return testConfig({ MIGRATE_DATABASE_URL: "postgres://owner:owner@localhost:5432/gitai", ...overrides });
}

const vars: ChVars = {
  ch_db: "gitai",
  ch_quarantine_db: "otel_quarantine",
  pg_host: "postgres",
  pg_port: 5432,
  pg_user: "gitai_dict",
  pg_password: "dict-pass",
  pg_db: "gitai",
};

function file(name: string, text: string): MigrationFile {
  return { version: 1, name, sql: text, checksum: "x" };
}

describe("splitStatements", () => {
  it("split_ignores_semicolon_in_inline_comment", () => {
    // A `;` inside an inline comment does not end a statement (Rust-era T04-R2).
    expect(splitStatements("SELECT 1 -- note;\n;")).toEqual(["SELECT 1"]);
    expect(splitStatements("SELECT 1 -- note;\nFROM t;")).toEqual(["SELECT 1\nFROM t"]);
  });

  it("split_ignores_dashes_inside_quoted_value", () => {
    // A rendered value with an escaped quote and dashes must not hide the closing `;` (Rust-era T04F1-R1).
    const rendered = renderPlaceholders("CREATE X PASSWORD '{{PG_PASSWORD}}');", {
      ...vars,
      pg_password: "a'b--c",
    });
    expect(rendered).toBe("CREATE X PASSWORD 'a\\'b--c');");
    expect(splitStatements(rendered)).toEqual(["CREATE X PASSWORD 'a\\'b--c')"]);
  });

  it("handles a value that ends in a backslash", () => {
    const rendered = renderPlaceholders("SELECT '{{PG_PASSWORD}}'; -- c", { ...vars, pg_password: "a\\" });
    expect(splitStatements(rendered)).toEqual(["SELECT 'a\\\\'"]);
  });

  it("splits several statements and skips comment-only and blank lines", () => {
    expect(splitStatements("-- header\nA\n  B;\n\n-- mid\nC;\n")).toEqual(["A\n  B", "C"]);
  });

  it("rejects a last statement without a semicolon", () => {
    expect(() => splitStatements("SELECT 1;\nSELECT 2")).toThrow(/does not end with ';'/);
  });
});

describe("limits of the line-based splitter (T04-R3)", () => {
  // The splitter is line based, as the task specifies. These tests pin what it refuses, so a later migration author
  // gets a clear error instead of a silent mis-split. Error messages name the line and never quote it.
  it("accepts a ';' inside a string on one line", () => {
    expect(splitStatements("SELECT 'a;b';")).toEqual(["SELECT 'a;b'"]);
    expect(splitStatements("SELECT 'a;'; -- x")).toEqual(["SELECT 'a;'"]);
  });

  it("refuses a string literal that continues on the next line", () => {
    expect(() => splitStatements("SELECT 'a;\nb';")).toThrow(
      /line 1 .* string that continues on the next line/,
    );
  });

  it("refuses a block comment", () => {
    expect(() => splitStatements("SELECT 1;\n/* x;\n*/\nSELECT 2;")).toThrow(/line 2 .* block comment/);
    expect(() => splitStatements("SELECT 1 /* x */;")).toThrow(/block comment/);
  });

  it("accepts '/*' inside a string and in a line comment", () => {
    expect(splitStatements("SELECT '/*';\nSELECT 2; -- /* x")).toEqual(["SELECT '/*'", "SELECT 2"]);
  });

  it("refuses two statements on one line", () => {
    expect(() => splitStatements("SELECT 1; SELECT 2;")).toThrow(/line 1 .* code after a ';'/);
  });

  it("refuses a value with a line break and does not quote it", () => {
    const secret = "pw\n;rest";
    const err = (): string => {
      try {
        renderPlaceholders("SELECT '{{PG_PASSWORD}}';", { ...vars, pg_password: secret });
      } catch (e) {
        return e instanceof Error ? e.message : "";
      }
      return "";
    };
    expect(err()).toMatch(/\{\{PG_PASSWORD\}\} contains a line break/);
    expect(err()).not.toContain("rest");
  });

  it("splits the real ClickHouse migrations without hitting a limit", async () => {
    const files = await loadMigrations(testConfig().migrations_dir, "clickhouse");
    const rendered = renderClickhouse(files, vars);
    // derived from the directory: later tasks add files (T18: 18xx) and no hard-coded list may break them
    const onDisk = readdirSync(testConfig().migrations_dir + "/clickhouse")
      .filter((f) => f.endsWith(".sql"))
      .sort();
    expect(onDisk.slice(0, 2)).toEqual(["0401_init.sql", "0402_otel.sql"]);
    expect(rendered.map((r) => r.name)).toEqual(onDisk);
    for (const r of rendered) {
      // the two seeded files are large; later tasks' additive files (T18: 1801, 1802; CHU1: 0403, 1810) are small
      expect(r.statements.length).toBeGreaterThanOrEqual(
        ["0401_init.sql", "0402_otel.sql"].includes(r.name) ? 18 : 1,
      );
      expect(r.statements.join("\n")).not.toContain("{{");
    }
  });
});

describe("maskSecrets (T04-R2)", () => {
  it("masks the raw and the escaped form and ignores empty secrets", () => {
    const raw = "SEC'RET\\PW9";
    const escaped = "SEC\\'RET\\\\PW9";
    expect(maskSecrets(`in scope SELECT '${escaped}' and ${raw}`, [raw, escaped, ""])).toBe(
      "in scope SELECT '***' and ***",
    );
  });
});

describe("renderPlaceholders", () => {
  it("render_rejects_unknown_placeholder", () => {
    expect(() => renderPlaceholders("SELECT {{NOPE}};", vars)).toThrow(/unknown placeholder \{\{NOPE\}\}/);
  });

  it("rejects an invalid database name and an invalid port", () => {
    expect(() => renderPlaceholders("x", { ...vars, ch_db: "a b" })).toThrow(/database name/);
    expect(() => renderPlaceholders("x", { ...vars, pg_port: 0 })).toThrow(/port/);
  });

  it("placeholders_all_replaced: renders every placeholder of a file", () => {
    const text =
      "CREATE TABLE {{CH_DB}}.t; {{CH_QUARANTINE_DB}} {{PG_HOST}} {{PG_PORT}} {{PG_USER}} {{PG_PASSWORD}} {{PG_DB}}";
    const out = renderPlaceholders(text, vars);
    expect(out).toBe("CREATE TABLE gitai.t; otel_quarantine postgres 5432 gitai_dict dict-pass gitai");
    expect(out).not.toContain("{{");
  });

  it("renderClickhouse returns the split statements per file", () => {
    const out = renderClickhouse([file("0001_a.sql", "A {{CH_DB}};\nB;")], vars);
    expect(out).toEqual([{ version: 1, name: "0001_a.sql", statements: ["A gitai", "B"] }]);
  });
});

describe("slugFromName and percent decoding", () => {
  it("slug_from_name", () => {
    expect(slugFromName("Acme (test)")).toBe("acme-test");
    expect(slugFromName("  --Hello,  World!--")).toBe("hello-world");
    expect(() => slugFromName("(((")).toThrow(/letter or a digit/);
  });

  it("percent_decoding", () => {
    const cfg = config({ DATABASE_URL: "postgres://u:p@db.example:6543/a%40b" });
    const v = chVarsFromConfig(cfg);
    expect(v.pg_db).toBe("a@b");
    expect(v.pg_port).toBe(6543);
    expect(v.pg_host).toBe("db.example");
  });
});

describe("chVarsFromConfig", () => {
  it("ch_vars_uses_dict_login", () => {
    const cfg = config({
      DATABASE_URL: "postgres://gitai:gitai@localhost:5432/gitai",
      CLICKHOUSE_PG_USER: "gitai_dict",
      CLICKHOUSE_PG_PASSWORD: "gitai_dict",
    });
    const v = chVarsFromConfig(cfg);
    expect(v.pg_user).toBe("gitai_dict");
    expect(v.pg_password).toBe("gitai_dict");
    const rendered = renderPlaceholders("user '{{PG_USER}}' password '{{PG_PASSWORD}}'", v);
    expect(rendered).toContain("user 'gitai_dict'");
    expect(rendered).not.toContain("password 'gitai'");
  });

  it("ch_vars_localhost_port_is_the_in_network_port", () => {
    const cfg = config({ DATABASE_URL: "postgres://gitai:gitai@localhost:7472/gitai" });
    expect(chVarsFromConfig(cfg).pg_port).toBe(5432);
  });

  it("ch_vars_pg_host_override", () => {
    const base = { DATABASE_URL: "postgres://gitai:gitai@localhost:5432/gitai" };
    expect(chVarsFromConfig(config({ ...base, CLICKHOUSE_PG_HOST: "pg.internal" })).pg_host).toBe(
      "pg.internal",
    );
    expect(chVarsFromConfig(config(base)).pg_host).toBe("postgres");
    expect(chVarsFromConfig(config({ DATABASE_URL: "postgres://u:p@pg.example/gitai" })).pg_host).toBe(
      "pg.example",
    );
  });
});

describe("loadMigrations", () => {
  async function folder(files: Record<string, string>): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "gitai-load-"));
    await mkdir(join(dir, "postgres"));
    for (const [name, text] of Object.entries(files)) {
      await writeFile(join(dir, "postgres", name), text);
    }
    return dir;
  }

  it("orders by the numeric prefix, records a sha256 checksum and ignores non-sql files", async () => {
    const dir = await folder({ "0010_b.sql": "B;", "0002_a.sql": "A;", "README.md": "x" });
    try {
      const files = await loadMigrations(dir, "postgres");
      expect(files.map((f) => [f.version, f.name])).toEqual([
        [2, "0002_a.sql"],
        [10, "0010_b.sql"],
      ]);
      expect(files[0]?.checksum).toBe("73c5754a2bb8796123dc24b0f7f7a5219f24eebff1e1807e1662e9a147d88c7c");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects a duplicate number and a malformed name", async () => {
    const dup = await folder({ "0001_a.sql": "A;", "0001_b.sql": "B;" });
    const bad = await folder({ "1_a.sql": "A;" });
    try {
      await expect(loadMigrations(dup, "postgres")).rejects.toThrow(/share the number 0001/);
      await expect(loadMigrations(bad, "postgres")).rejects.toThrow(/does not match NNNN_description.sql/);
      await expect(loadMigrations(dup, "clickhouse")).rejects.toThrow(/cannot read migrations folder/);
    } finally {
      await rm(dup, { recursive: true, force: true });
      await rm(bad, { recursive: true, force: true });
    }
  });
});
