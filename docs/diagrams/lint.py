"""Check the docs for GFM pitfalls: table column counts, tables split by blank lines, unclosed fences, broken relative links and anchors.

Usage: uv run docs/diagrams/lint.py [docs_dir]   (exits 1 if issues are found)
"""
import re, sys, os, glob

def cells(line):
    s = line.strip()
    if s.startswith('|'): s = s[1:]
    if s.endswith('|') and not s.endswith('\\|'): s = s[:-1]
    # GFM splits on unescaped pipes even inside backticks
    return re.split(r'(?<!\\)\|', s)

def slug(h):
    h = h.strip().lower()
    h = re.sub(r'[^\w\- ]', '', h)
    return h.replace(' ', '-')

def check(path, anchors_by_file):
    issues = []
    lines = open(path).read().split('\n')
    in_fence = False; fence_start = 0
    i = 0
    prev_table_end = None
    while i < len(lines):
        l = lines[i]
        if re.match(r'^\s*```', l):
            in_fence = not in_fence; fence_start = i
            i += 1; continue
        if in_fence: i += 1; continue
        if l.lstrip().startswith('|'):
            start = i
            block = []
            while i < len(lines) and lines[i].lstrip().startswith('|'):
                block.append((i, lines[i])); i += 1
            sep_ok = len(block) > 1 and re.match(r'^\s*\|?\s*:?-{3,}', block[1][1])
            if not sep_ok:
                issues.append(f"{start+1}: table rows without header/separator (blank line inside a table?)")
                continue
            n = len(cells(block[0][1]))
            for ln, row in block:
                c = len(cells(row))
                if c != n:
                    issues.append(f"{ln+1}: row has {c} cells, header has {n} (unescaped | inside a cell?)")
            continue
        for m in re.finditer(r'\]\(([^)\s]+)\)', l):
            tgt = m.group(1)
            if re.match(r'^[a-z]+:', tgt): continue
            f, _, a = tgt.partition('#')
            fp = os.path.normpath(os.path.join(os.path.dirname(path), f)) if f else path
            if f and not os.path.exists(fp):
                issues.append(f"{i+1}: broken link {tgt}")
            elif a and fp.endswith('.md') and a not in anchors_by_file.get(fp, set()):
                issues.append(f"{i+1}: broken anchor {tgt}")
        i += 1
    if in_fence:
        issues.append(f"{fence_start+1}: unclosed code fence")
    return issues

root = sys.argv[1] if len(sys.argv) > 1 else os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
files = sorted(glob.glob(os.path.join(root, '**/*.md'), recursive=True))
anchors = {}
for f in files:
    anchors[os.path.normpath(f)] = {slug(re.sub(r'^#+\s*', '', l)) for l in open(f) if re.match(r'^#{1,6} ', l)}
total = 0
for f in files:
    iss = check(f, anchors)
    for x in iss: print(f"{os.path.relpath(f, root)}:{x}")
    total += len(iss)
print(f"{len(files)} files, {total} issues")
sys.exit(1 if total else 0)
