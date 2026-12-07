// @gitai/gitops (T07): all git work through the git CLI (09 section 5.5, section 10 D7).
export { GitError, type GitErrorCode } from "./errors.js";
export { DEFAULT_REFSPECS, Mirror, type FetchOptions } from "./mirror.js";
export { gitIn } from "./runner.js";
export { EMPTY_TREE, type BlameLine, type CommitInfo, type FileLines } from "./types.js";
