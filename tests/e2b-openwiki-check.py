"""Check installed OpenWiki hosts and one real stdio MCP handshake."""
import json
from pathlib import Path
import subprocess
import tomllib


home = Path.home()
host_configs = {
    "claude": ".claude.json",
    "cursor": ".cursor/mcp.json",
    "opencode": ".config/opencode/opencode.jsonc",
    "copilot": ".copilot/mcp-config.json",
    "kiro": ".kiro/settings/mcp.json",
    "antigravity": ".gemini/config/mcp_config.json",
}
host_skills = {
    "claude": ".claude/skills/openwiki/SKILL.md",
    "cursor": ".cursor/skills/openwiki/SKILL.md",
    "opencode": ".config/opencode/skills/openwiki/SKILL.md",
    "copilot": ".copilot/skills/openwiki/SKILL.md",
    "kiro": ".kiro/skills/openwiki/SKILL.md",
    "antigravity": ".gemini/antigravity-cli/skills/openwiki/SKILL.md",
}
for host, location in host_configs.items():
    assert (home / host_skills[host]).is_file()
    config = json.loads((home / location).read_text(encoding="utf-8"))
    server = config["mcp" if host == "opencode" else "mcpServers"]["openwiki"]
    if host == "opencode":
        assert server["command"] == ["openwiki", "mcp", "--host", host]
    else:
        assert server["command"] == "openwiki"
        assert server["args"] == ["mcp", "--host", host]

config = tomllib.loads((home / ".codex/config.toml").read_text(encoding="utf-8"))
assert config["mcp_servers"]["openwiki"]["command"] == "openwiki"
assert config["mcp_servers"]["openwiki"]["args"] == ["mcp", "--host", "codex"]
assert (home / ".agents/skills/openwiki/SKILL.md").is_file()
zcode = json.loads((home / ".zcode/cli/config.json").read_text())
assert zcode["mcp"]["servers"]["openwiki"]["args"] == ["mcp", "--host", "zcode"]
assert (home / ".zcode/skills/openwiki/SKILL.md").is_file()

request = {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
    "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "agenthub-check", "version": "1"}}}
for host in ("codex", "zcode", "devin", "grokbot", "autoclaw"):
    process = subprocess.Popen(["openwiki", "mcp", "--host", host], stdin=subprocess.PIPE,
                           stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    try:
        process.stdin.write(json.dumps(request) + "\n")
        process.stdin.flush()
        assert json.loads(process.stdout.readline())["result"]["serverInfo"]
        process.stdin.write(json.dumps({"jsonrpc": "2.0", "id": 2, "method": "tools/list"}) + "\n")
        process.stdin.flush()
        tools = json.loads(process.stdout.readline())["result"]["tools"]
        names = {tool["name"] for tool in tools}
        assert {"openwiki_search", "openwiki_read"} <= names
        print(f"{host}: {len(names)} MCP tools verified")
    finally:
        process.terminate()
        process.wait(timeout=10)
