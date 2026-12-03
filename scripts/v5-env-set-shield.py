#!/usr/bin/env python3
from __future__ import annotations

import argparse
import datetime as dt
import json
import shutil
from pathlib import Path


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("env_file", type=Path)
    parser.add_argument("--key-id")
    parser.add_argument("--node-id")
    parser.add_argument("--public-key")
    parser.add_argument("--edge-required", choices=["true", "false"], required=True)
    parser.add_argument("--shield-required", choices=["true", "false"], required=True)
    parser.add_argument("--valid-days", type=int, default=90)
    args = parser.parse_args()

    lines = args.env_file.read_text().splitlines()
    values: dict[str, str] = {}
    for line in lines:
        if "=" in line and not line.lstrip().startswith("#"):
            key, value = line.split("=", 1)
            values[key] = value

    updates = {
        "OXY_V5_EDGE_REQUIRED": args.edge_required,
        "OXY_V5_SHIELD_REQUIRED": args.shield_required,
    }
    if args.key_id or args.node_id or args.public_key:
        if not (args.key_id and args.node_id and args.public_key):
            raise SystemExit("key-id, node-id, and public-key must be provided together")
        keys = json.loads(values.get("OXY_V5_EDGE_KEYS_JSON") or "{}")
        now = dt.datetime.now(dt.timezone.utc)
        keys[args.key_id] = {
            "nodeId": args.node_id,
            "publicKey": args.public_key,
            "status": "active",
            "notBefore": (now - dt.timedelta(hours=1)).isoformat().replace("+00:00", "Z"),
            "notAfter": (now + dt.timedelta(days=args.valid_days))
            .isoformat()
            .replace("+00:00", "Z"),
        }
        updates["OXY_V5_EDGE_KEYS_JSON"] = json.dumps(keys, separators=(",", ":"))

    stamp = dt.datetime.now(dt.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    shutil.copy2(args.env_file, args.env_file.with_name(f".env.backup-{stamp}"))
    seen: set[str] = set()
    result: list[str] = []
    for line in lines:
        if "=" in line and not line.lstrip().startswith("#"):
            key = line.split("=", 1)[0]
            if key in updates:
                result.append(f"{key}={updates[key]}")
                seen.add(key)
                continue
        result.append(line)
    for key, value in updates.items():
        if key not in seen:
            result.append(f"{key}={value}")
    args.env_file.write_text("\n".join(result).rstrip() + "\n")
    print(
        json.dumps(
            {
                "updated": str(args.env_file),
                "edgeRequired": args.edge_required,
                "shieldRequired": args.shield_required,
                "keyId": args.key_id,
            }
        )
    )


if __name__ == "__main__":
    main()
