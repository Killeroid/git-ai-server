// ESLint 9 flat config for web/ (T13; 09 section 9 items 1 and 3). `pnpm lint` runs with --max-warnings 0.
// The Next.js ESLint plugin is not in 09 section 1, so only typescript-eslint rules apply (docs/questions/T13-q1.md).
import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import tseslint from "typescript-eslint";

const throwError = {
  selector: 'ThrowStatement > NewExpression[callee.name="Error"]',
  message: "throw ApiError (or a class of this app) for an expected failure",
};

export default defineConfig(
  { ignores: [".next/**", "node_modules/**", "playwright-report/**", "test-results/**", "next-env.d.ts"] },
  {
    files: ["**/*.ts", "**/*.tsx"],
    extends: [
      js.configs.recommended,
      tseslint.configs.strictTypeChecked,
      tseslint.configs.stylisticTypeChecked,
    ],
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/no-non-null-assertion": "error",
      "@typescript-eslint/ban-ts-comment": [
        "error",
        { "ts-ignore": true, "ts-expect-error": true, "ts-nocheck": true, "ts-check": false },
      ],
      "@typescript-eslint/no-floating-promises": "error",
      // The wire shapes of 09 section 4.4 are written as `type` aliases there; keep that spelling.
      "@typescript-eslint/consistent-type-definitions": "off",
      // `onClick={() => setOpen(!open)}` is the usual React form.
      "@typescript-eslint/no-confusing-void-expression": ["error", { ignoreArrowShorthand: true }],
      "@typescript-eslint/no-unsafe-type-assertion": "error",
      "no-console": "error",
      "no-alert": "error",
      "no-restricted-syntax": ["error", throwError],
    },
  },
  {
    files: ["*.mjs", "*.config.ts"],
    rules: { "no-restricted-syntax": "off" },
  },
  {
    // Tests may use non-null assertions and may throw plain errors.
    files: ["tests/**/*.ts"],
    rules: {
      "@typescript-eslint/no-non-null-assertion": "off",
      "no-restricted-syntax": "off",
    },
  },
);
