// ESLint 9 flat config (T01; 09 section 9 item 3, section 10.8 TS6 and TS12). `lint` and CI run with --max-warnings 0.
import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import tseslint from "typescript-eslint";

const throwError = {
  selector: 'ThrowStatement > NewExpression[callee.name="Error"]',
  message: "throw AppError or the package's own error class for an expected failure",
};
const bareDate = [
  { selector: 'NewExpression[callee.name="Date"][arguments.length=0]', message: "use stores.clock.now()" },
  {
    selector: 'CallExpression[callee.object.name="Date"][callee.property.name="now"]',
    message: "use stores.clock.now()",
  },
];

// Rules that need no type information: they also apply to the root configuration files.
const untypedRules = {
  "@typescript-eslint/no-explicit-any": "error",
  "@typescript-eslint/no-non-null-assertion": "error",
  "@typescript-eslint/ban-ts-comment": [
    "error",
    { "ts-ignore": true, "ts-expect-error": true, "ts-nocheck": true, "ts-check": false },
  ],
  "no-console": "error",
  "no-restricted-syntax": ["error", throwError, ...bareDate],
};

export default defineConfig(
  {
    ignores: [
      "**/dist/**",
      ".claude/**", // agent worktrees live under .claude/worktrees (never lint another worktree)
      "**/node_modules/**",
      "server/packages/native/**",
      "server/packages/core/src/db/schema.generated.ts",
      "web/**",
      "tests/**",
      "deploy/**",
      "docs/**",
    ],
  },
  {
    files: ["server/packages/**/*.ts"],
    extends: [
      js.configs.recommended,
      tseslint.configs.strictTypeChecked,
      tseslint.configs.stylisticTypeChecked,
    ],
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
    rules: {
      ...untypedRules,
      "@typescript-eslint/no-floating-promises": "error",
      // An unchecked cast is allowed only directly after a zod parse or a type guard, with a one-line
      // disable comment that names that reason (09 section 10.8 TS12 item 6).
      "@typescript-eslint/no-unsafe-type-assertion": "error",
    },
  },
  {
    // Root tooling files (this file, vitest.config.ts, vitest.shared.ts): no type information.
    files: ["*.mjs", "*.ts"],
    extends: [js.configs.recommended, tseslint.configs.strict, tseslint.configs.stylistic],
    rules: untypedRules,
  },
  {
    // Tests may use non-null assertions and ts comments, and may read the real time.
    files: ["**/*.test.ts", "**/test/**/*.ts"],
    rules: {
      "@typescript-eslint/no-non-null-assertion": "off",
      "@typescript-eslint/ban-ts-comment": "off",
      "no-restricted-syntax": ["error", throwError],
    },
  },
  {
    // The clock implementation is the one place that reads the real time.
    files: ["server/packages/core/src/clock.ts"],
    rules: { "no-restricted-syntax": ["error", throwError] },
  },
);
