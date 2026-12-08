"""One adapter per library, in the table's column order."""

from __future__ import annotations

import importlib

MODULES = (
    ("once_gate", "OnceGate"),
    ("delego", "Delego"),
    ("hitl_handoff", "HitlHandoff"),
    ("countersign", "CountersignGate"),
    ("gargoyle", "Gargoyle"),
)


def load_gates():
    return [getattr(importlib.import_module(f"{__name__}.{module}"), name)() for module, name in MODULES]
