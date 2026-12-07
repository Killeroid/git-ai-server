"""Parse an authorship note (Git AI Standard v3: attestation section, a `---` divider, JSON metadata)."""

import json


def parse_note(content):
    """Return `(attestations, metadata)`.

    `attestations` is a list of `(file_path, [(entry, line_ranges), ...])`, for example
    `("src/a.py", [("s_0123456789abcd::t_89abcdef", "1-5")])`; `metadata` is the parsed JSON section.
    """
    lines = content.splitlines()
    divider = lines.index("---")
    attestations = []
    for line in lines[:divider]:
        if line.startswith("  "):
            entry, _, ranges = line.strip().partition(" ")
            attestations[-1][1].append((entry, ranges))
        elif line:
            attestations.append((line.strip('"'), []))
    return attestations, json.loads("\n".join(lines[divider + 1 :]))
