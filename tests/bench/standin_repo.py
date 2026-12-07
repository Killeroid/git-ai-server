"""Builds the I4 offline stand-in benchmark repository (no network), seed 42; see docs/integration/I4-report.md.

Usage: python3 -I tests/bench/standin_repo.py <dir>. 3000 commits on main over 400 files (each commit appends lines to 3 files),
then 25 pull request heads of 3 to 12 commits cut from main~N, each adding and editing lines. Written through
`git fast-import` so it takes seconds.
"""

import random
import subprocess
import sys

root = sys.argv[1]
rnd = random.Random(42)
subprocess.run(["git", "init", "-q", "-b", "main", root], check=True)
files = {f"src/mod{i // 20}/f{i}.ts": [] for i in range(400)}
out = []
mark = 0
ts = 1_760_000_000


def blob(data):
    global mark
    mark += 1
    out.append(f"blob\nmark :{mark}\ndata {len(data.encode())}\n{data}\n")
    return mark


def commit(ref, parent, changes, msg, n, mark_it=True):
    global mark, ts
    ts += 600
    who = f"dev{n % 7}@example.invalid"
    mark += 1
    this = mark
    lines = [
        f"commit {ref}",
        f"mark :{this}",
        f"author Dev <{who}> {ts} +0000",
        f"committer Dev <{who}> {ts} +0000",
        f"data {len(msg.encode())}\n{msg}",
    ]
    if parent is not None:
        lines.append(f"from :{parent}")
    for path, bid in changes:
        lines.append(f"M 100644 :{bid} {path}")
    out.append("\n".join(lines) + "\n")
    return this


state = {p: list(v) for p, v in files.items()}
head = None
main_marks = []
for n in range(3000):
    changes = []
    for p in rnd.sample(sorted(files), 3):
        state[p].extend(
            f"export const v{n}_{k} = {n * k};" for k in range(rnd.randint(4, 14))
        )
        changes.append((p, blob("\n".join(state[p]) + "\n")))
    head = commit("refs/heads/main", head, changes, f"commit {n}", n)
    main_marks.append(
        (head, {p: list(v) for p, v in state.items()} if n % 100 == 0 else None)
    )
snapshots = {m: s for m, s in main_marks if s is not None}
for p in range(25):
    base_mark = rnd.choice(sorted(snapshots)[:-5])
    pstate = {k: list(v) for k, v in snapshots[base_mark].items()}
    parent = base_mark
    for c in range(rnd.randint(3, 12)):
        changes = []
        for path in rnd.sample(sorted(files), rnd.randint(2, 8)):
            lines = pstate[path]
            for _ in range(rnd.randint(5, 40)):
                lines.append(f"export const pr{p}_{c}_{len(lines)} = {c};")
            if len(lines) > 30:
                del lines[rnd.randint(0, 20) : rnd.randint(21, 29)]
            changes.append((path, blob("\n".join(lines) + "\n")))
        parent = commit(
            f"refs/pull/{p + 1}/head",
            parent,
            changes,
            f"pr {p} commit {c}",
            9000 + p * 20 + c,
        )
data = "".join(out)
subprocess.run(
    ["git", "-C", root, "fast-import", "--quiet"], input=data.encode(), check=True
)
subprocess.run(["git", "-C", root, "config", "gc.auto", "0"], check=True)
print(
    subprocess.run(
        ["git", "-C", root, "rev-list", "--count", "--all"],
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()
)
