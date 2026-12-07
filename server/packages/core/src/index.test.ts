import { describe, expect, it } from "vitest";
import * as core from "./index.js";

describe("public surface", () => {
  // 09 section 5.1 and 5.2: every name the contract lists is exported by the package entry.
  it("public_surface", () => {
    const exported = new Map(Object.entries(core));
    const named = [
      "loadConfig",
      "testClockEnabled",
      "ConfigError",
      "Secret",
      "AppError",
      "connectStores",
      "SystemClock",
      "TestClock",
      "newId",
      "toSafeInt",
      "createRawArchive",
      "createLogger",
      "getLogger",
      "isOrgAdmin",
      "principalId",
      "requireScope",
      "resolveCli",
      "resolveWeb",
    ];
    for (const name of named) {
      expect(exported.has(name), name).toBe(true);
    }
    const namespaces: Record<string, string[]> = {
      db: ["withOrg", "withPlatform"],
      settings: ["get", "value", "set", "defaultFor", "KNOWN_KEYS"],
      audit: ["record"],
      ch: ["insertRows", "exec"],
      crypto: ["seal", "open", "sealWith", "openWith"],
      policy: ["perPersonEnabled", "canViewPerson", "viewablePeople", "canReadTranscript"],
      notes: ["currentNote", "currentRanges", "sessions", "hasNote"],
      jobs: [],
      migrate: ["run"],
      email: ["send"],
      pending: ["hold"],
    };
    for (const [ns, members] of Object.entries(namespaces)) {
      const value = exported.get(ns);
      expect(typeof value, ns).toBe("object");
      const keys = Object.keys(value ?? {});
      for (const m of members) {
        expect(keys, `${ns}.${m}`).toContain(m);
      }
    }
  });
});
