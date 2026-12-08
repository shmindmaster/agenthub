"""Optional private-overlay lookup shared by the media-studio scripts.

Public defaults live beside the code. When AGENTHUB_OVERLAY names an overlay root that holds
privacy/<name>, that file replaces the public default; with no overlay the default is used.
"""
from __future__ import annotations

import os
from pathlib import Path


def resolve(name, default):
    root = os.environ.get("AGENTHUB_OVERLAY")
    if root:
        candidate = Path(root) / "privacy" / name
        if candidate.is_file():
            return candidate
    return Path(default)
