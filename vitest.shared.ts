import { resolve } from "node:path";
import type { TestProjectInlineConfiguration } from "vitest/config";

const TS_PACKAGES = ["core", "compat", "gitops", "api", "worker"];

/**
 * The two vitest projects (09 section 8.1) for tests found under `root` in the folders matched by `prefix`:
 * `unit` (`<prefix>src` test files, no stores) and `integration` (`<prefix>test` int test files, against the
 * compose stores). `@gitai/<name>` resolves to the package sources, so tests need no prior `tsc -b`;
 * `@gitai/native` resolves to the addon loader.
 */
function projects(root: string, packages: string, prefix: string): TestProjectInlineConfiguration[] {
  const alias: Record<string, string> = { "@gitai/native": resolve(packages, "native/index.js") };
  for (const name of TS_PACKAGES) {
    alias[`@gitai/${name}`] = resolve(packages, name, "src/index.ts");
  }
  return [
    {
      root,
      resolve: { alias },
      test: {
        name: "unit",
        include: [`${prefix}src/**/*.test.ts`],
        environment: "node",
        // a cold TypeScript import (`skeleton_imports`) took more than 5 s on a loaded machine
        testTimeout: 30000,
      },
    },
    {
      root,
      resolve: { alias },
      test: {
        name: "integration",
        include: [`${prefix}test/**/*.int.test.ts`],
        environment: "node",
        testTimeout: 30000,
        hookTimeout: 120000,
      },
    },
  ];
}

/** Projects of one package, for the package's own vitest.config.ts (`pnpm --filter @gitai/<name> test`). */
export function packageProjects(dir: string): TestProjectInlineConfiguration[] {
  return projects(dir, resolve(dir, ".."), "");
}

/** The same two projects over every package, for the root vitest.config.ts (`vitest run --project unit`). */
export function workspaceProjects(root: string): TestProjectInlineConfiguration[] {
  return projects(root, resolve(root, "server/packages"), "server/packages/*/");
}
