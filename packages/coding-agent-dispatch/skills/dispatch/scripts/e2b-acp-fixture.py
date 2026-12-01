"""Credential-free ACP fixture for a sandbox initialization smoke check."""
import json
import sys

for line in sys.stdin:
    request = json.loads(line)
    if request.get("method") == "initialize":
        response = {
            "jsonrpc": "2.0",
            "id": request["id"],
            "result": {"protocolVersion": 1, "agentCapabilities": {}, "authMethods": []},
        }
        print(json.dumps(response), flush=True)
