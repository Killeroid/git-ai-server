export class BuildConfigError extends Error {}

/**
 * Review note T13-R3: a deploy build (PROD_BUILD=1, set by the image build for deployment) must not carry the dev
 * login form (NEXT_PUBLIC_DEV_AUTH=1). The dev compose stack sets only NEXT_PUBLIC_DEV_AUTH, so it is unaffected.
 */
export function assertBuildEnv(env: Record<string, string | undefined>): void {
  if (env.PROD_BUILD === "1" && env.NEXT_PUBLIC_DEV_AUTH === "1") {
    throw new BuildConfigError("NEXT_PUBLIC_DEV_AUTH=1 is not allowed in a production build (PROD_BUILD=1)");
  }
}
