"""A fake coding agent that drives `git-ai checkpoint` the way Claude Code's hooks do.

Only public CLI surfaces are used: `git-ai checkpoint claude --hook-input <json>` (upstream
`src/commands/checkpoint_agent/presets/claude.rs`). The model is read by the CLI from the transcript JSONL file.
"""

import hashlib
import json
import secrets
import uuid
from datetime import UTC, datetime
from pathlib import Path

TEMPLATE = (
    Path(__file__).resolve().parent.parent / "data" / "claude_transcript_template.jsonl"
)


def now_iso():
    return datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


class FakeAgent:
    def __init__(self, dev, repo_dir, session_id=None, model="claude-sonnet-4-5"):
        self.dev = dev
        self.repo = Path(repo_dir)
        self.session_id = session_id or str(uuid.uuid4())
        self.model = model
        self.session_key = (
            "s_" + hashlib.sha256(f"claude:{self.session_id}".encode()).hexdigest()[:14]
        )
        folder = str(self.repo).replace("/", "-")
        self.transcript_path = (
            dev.home / ".claude" / "projects" / folder / f"{self.session_id}.jsonl"
        )
        self.transcript_path.parent.mkdir(parents=True, exist_ok=True)
        self._last_uuid = None
        self._seed_transcript()

    def _seed_transcript(self):
        """Copy the upstream example transcript, rewriting ids, cwd, model and timestamps; keep the parent chain."""
        fresh = {}
        lines = []
        for raw in TEMPLATE.read_text().splitlines():
            line = json.loads(raw)
            for key in ("uuid", "parentUuid"):
                if line.get(key) is not None:
                    line[key] = fresh.setdefault(line[key], str(uuid.uuid4()))
            line["sessionId"] = self.session_id
            line["cwd"] = str(self.repo)
            line["timestamp"] = now_iso()
            message = line.get("message")
            if isinstance(message, dict) and message.get("role") == "assistant":
                message["model"] = self.model
            self._last_uuid = line["uuid"]
            lines.append(line)
        self.transcript_path.write_text(
            "".join(json.dumps(line) + "\n" for line in lines)
        )

    def _append(self, kind, message, **extra):
        line = {
            "parentUuid": self._last_uuid,
            "isSidechain": False,
            "userType": "external",
            "cwd": str(self.repo),
            "sessionId": self.session_id,
            "type": kind,
            "message": message,
            "uuid": str(uuid.uuid4()),
            "timestamp": now_iso(),
            **extra,
        }
        self._last_uuid = line["uuid"]
        with self.transcript_path.open("a") as handle:
            handle.write(json.dumps(line) + "\n")

    def _checkpoint(self, event, tool, path, tool_use_id):
        payload = {
            "session_id": self.session_id,
            "transcript_path": str(self.transcript_path),
            "cwd": str(self.repo),
            "hook_event_name": event,
            "tool_name": tool,
            "tool_input": {"file_path": str(path)},
            "tool_use_id": tool_use_id,
        }
        self.dev.git_ai(
            "checkpoint", "claude", "--hook-input", json.dumps(payload), cwd=self.repo
        )

    def _run_tool(self, tool, rel_path, content):
        path = self.repo / rel_path
        tool_use_id = "toolu_" + secrets.token_hex(12)
        self._checkpoint("PreToolUse", tool, path, tool_use_id)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content)
        self._append(
            "assistant",
            {
                "role": "assistant",
                "model": self.model,
                "content": [
                    {
                        "type": "tool_use",
                        "id": tool_use_id,
                        "name": tool,
                        "input": {"file_path": str(path), "content": content},
                    }
                ],
            },
            requestId="req_" + secrets.token_hex(12),
        )
        self._append(
            "user",
            {
                "role": "user",
                "content": [
                    {"tool_use_id": tool_use_id, "type": "tool_result", "content": "ok"}
                ],
            },
        )
        self._checkpoint("PostToolUse", tool, path, tool_use_id)

    def edit(self, rel_path, new_content):
        """An `Edit` tool call (a `Write` when the file is new)."""
        self._run_tool(
            "Edit" if (self.repo / rel_path).exists() else "Write",
            rel_path,
            new_content,
        )

    def write(self, rel_path, content):
        self._run_tool("Write", rel_path, content)
