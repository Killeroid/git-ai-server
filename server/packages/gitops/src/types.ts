/** 09 section 5.5 data shapes; property names are the contract spelling (snake_case). */
export interface CommitInfo {
  sha: string;
  parents: string[];
  author_name: string;
  author_email: string;
  committer_email: string;
  authored_at: Date;
  committed_at: Date;
  subject: string;
  trailers: [string, string][];
}

/** `lines` are 1-based numbers in the new version of the file, ascending and unique. */
export interface FileLines {
  path: string;
  lines: number[];
}

export interface BlameLine {
  final_line: number;
  orig_commit: string;
  orig_line: number;
  orig_path: string;
}

/** The empty tree object id (09 section 10 D7). */
export const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
