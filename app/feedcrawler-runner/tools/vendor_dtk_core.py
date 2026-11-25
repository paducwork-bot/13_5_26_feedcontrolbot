"""Refresh the pinned, namespaced subset from a local upstream checkout."""

from __future__ import annotations

import ast
import hashlib
import json
import subprocess
import sys
from pathlib import Path

REVISION = "ed4ec42534b1194f8d8c18be7b4ba493334f5321"
ROOTS = [
    "dtk.platforms.tiktok.endpoints",
    "dtk.platforms.tiktok.parser",
    "dtk.platforms.douyin.endpoints",
    "dtk.platforms.douyin.parser",
    "dtk.signing.native.signer",
    "dtk.transport.wreq_transport",
    "dtk.media.plan",
]


def vendor(checkout: Path):
    revision = subprocess.check_output(
        ["git", "-C", str(checkout), "rev-parse", "HEAD"], text=True
    ).strip()
    if revision != REVISION:
        raise SystemExit("Upstream revision differs from the reviewed pin")
    if subprocess.check_output(
        ["git", "-C", str(checkout), "status", "--porcelain"], text=True
    ).strip():
        raise SystemExit("Upstream checkout must be clean")
    source = checkout / "src"
    target = Path(__file__).resolve().parents[1] / "feedcrawler/_vendor"
    target.mkdir(parents=True, exist_ok=True)
    (target / "__init__.py").write_text(
        '"""Pinned third-party components; see dtk/PROVENANCE.json."""\n'
    )
    queue, seen, manifest = list(ROOTS), set(), {}

    def resolve(name):
        p = source.joinpath(*name.split("."))
        return p.with_suffix(".py") if p.with_suffix(".py").exists() else p / "__init__.py"

    while queue:
        name = queue.pop()
        path = resolve(name)
        if name in seen or not path.exists():
            continue
        seen.add(name)
        original = path.read_text()
        # Upstream package exports load unrelated servers/adapters. Keep only
        # the models export package; other modules use explicit imports.
        if path.name == "__init__.py" and name != "dtk.models":
            content = '"""Namespaced upstream package; eager exports omitted by FeedControl."""\n'
        else:
            content = original
            for node in ast.walk(ast.parse(original)):
                if (
                    isinstance(node, ast.ImportFrom)
                    and node.module
                    and (node.module == "dtk" or node.module.startswith("dtk."))
                ):
                    queue.append(node.module)
                    queue.extend(node.module + "." + alias.name for alias in node.names)
                elif isinstance(node, ast.Import):
                    queue.extend(
                        alias.name for alias in node.names if alias.name.startswith("dtk.")
                    )
            content = content.replace("from dtk.", "from feedcrawler._vendor.dtk.")
            content = content.replace("import dtk.", "import feedcrawler._vendor.dtk.")
        parts = name.split(".")
        queue.extend(".".join(parts[:i]) for i in range(1, len(parts)))
        relative = path.relative_to(source)
        dest = target / relative
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_text(content)
        manifest[str(relative)] = hashlib.sha256(path.read_bytes()).hexdigest()

    for name in ("LICENSE", "NOTICE"):
        if (checkout / name).exists():
            (target / "dtk" / name).write_bytes((checkout / name).read_bytes())
    (target / "dtk/PROVENANCE.json").write_text(
        json.dumps(
            {
                "source": "https://github.com/Evil0ctal/Douyin_TikTok_Download_API",
                "revision": REVISION,
                "license": "Apache-2.0",
                "modifications": [
                    "Absolute Python imports namespaced under feedcrawler._vendor",
                    "Package initializers omit eager exports except models",
                ],
                "upstream_sha256": dict(sorted(manifest.items())),
            },
            indent=2,
        )
        + "\n"
    )
    print(f"Vendored {len(manifest)} modules at {revision}")


if __name__ == "__main__":
    vendor(Path(sys.argv[1]).resolve())
