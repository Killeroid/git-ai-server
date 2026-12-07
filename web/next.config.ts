import type { NextConfig } from "next";
import { assertBuildEnv } from "./src/lib/build-guard";

assertBuildEnv(process.env);

// Framing and referrer protections on every response (T13-R1). A script-src policy is a later follow-up.
const SECURITY_HEADERS = [
  {
    key: "Content-Security-Policy",
    value: "frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'",
  },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "same-origin" },
  { key: "X-Content-Type-Options", value: "nosniff" },
];

const config: NextConfig = {
  output: "standalone",
  poweredByHeader: false,
  // `pnpm lint` is the lint step; the Next.js ESLint plugin is not among the packages of 09 section 1
  eslint: { ignoreDuringBuilds: true },
  // web/ is its own project (09 section 2): trace files from here, not from a lockfile higher up in the repo
  outputFileTracingRoot: process.cwd(),
  headers: () => Promise.resolve([{ source: "/:path*", headers: SECURITY_HEADERS }]),
};

export default config;
