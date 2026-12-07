import { randomUUID } from "node:crypto";
import { Mirror } from "../mirror.js";
import { type FixtureRepo, tempDir } from "./repo.js";

export interface TestMirror {
  mirror: Mirror;
  root: string;
  id: string;
}

/** A mirror of `remote` (a `file://` URL stands in for GitHub), created through `Mirror.openOrClone`. */
export async function mirrorOf(remote: FixtureRepo): Promise<TestMirror> {
  const root = tempDir("gitops-mirrors-");
  const id = randomUUID();
  const mirror = await Mirror.openOrClone(root, id, remote.url);
  return { mirror, root, id };
}
