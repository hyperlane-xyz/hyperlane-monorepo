"""Compare local hyperlane-metric feedback on the current commit."""

import argparse
import os
from pathlib import Path
import re
from statistics import median
import subprocess
import tempfile
from time import perf_counter

REPO = Path(__file__).resolve().parents[2]
# Scoped to the locked procedural macros needed by hyperlane-metric.
MACROS = """
async-trait@0.1.89 darling_macro@0.14.4 derive-new@0.5.9 derive_builder_macro@0.12.0
displaydoc@0.2.5 serde_derive@1.0.228 thiserror-impl@1.0.63 thiserror-impl@2.0.18
tokio-macros@2.7.2 tracing-attributes@0.1.31 yoke-derive@0.8.1
zerofrom-derive@0.1.6 zerovec-derive@0.11.2
""".split()


def measure(cwd, command):
    start = perf_counter()
    result = subprocess.run(
        command, cwd=cwd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True
    )
    elapsed = (perf_counter() - start) * 1000
    output = result.stdout
    if result.returncode or "incomplete:" in output or "NOT checked:" in output:
        raise SystemExit(output)
    if command[1] == "test":
        summary = next(
            (s for s in output.splitlines() if s.startswith("test result: ok.")), ""
        )
        passed = re.search(r"(\d+) passed", summary)
        cached = re.search(r"(\d+) reused", summary)
        reused = int(cached[1]) if cached else 0
        if not passed or int(passed[1]) + reused != 4:
            raise SystemExit(f"Expected four hyperlane-metric tests\n{output}")
        print(f"  {command[0]} ran {passed[1]}, reused {reused}")
    return elapsed


def cases(original, action):
    yield "first", [original]
    yield "unchanged", [original] * 5
    bodies = [
        original.replace("None => host.to_owned()", f'None => format!("{{host}}:{port}")')
        for port in range(8001, 8006)
    ]
    yield "body edit", bodies
    if action == "test":
        yield "test edit", [
            bodies[-1].replace("file:///private-path", f"file:///path-{i}")
            for i in range(5)
        ]


def bench(root, action):
    # A common root lets Blaze resolve path dependencies between both workspaces.
    archive = root / "rust.tar"
    subprocess.run(
        ["git", "archive", "-o", archive, "HEAD", "rust/main", "rust/sealevel"],
        cwd=REPO,
        check=True,
    )
    subprocess.run(["tar", "-xf", archive], cwd=root, check=True)
    (root / "Cargo.toml").write_text("[workspace]\nmembers = []\n")
    main = root / "rust/main"
    os.environ["CARGO_TARGET_DIR"] = str(main / "target")
    args = [action, "-p", "hyperlane-metric"]
    if action == "test":
        args.append("--lib")
    blaze = ["blaze", *args, "--manifest-path", "rust/main/Cargo.toml"]
    blaze.extend(f"--allow-unsafe-script={name}" for name in MACROS)
    commands = [(main, ["cargo", *args, "--locked"]), (root, blaze)]
    for cwd, cmd in commands:
        subprocess.run([cmd[0], "--version"], cwd=cwd, check=True)

    source = main / "hyperlane-metric/src/utils.rs"
    original = source.read_text()
    for case, versions in cases(original, action):
        samples = {"cargo": [], "blaze": []}
        for i, version in enumerate(versions):
            if case in ("body edit", "test edit"):
                if version == source.read_text():
                    raise SystemExit(f"Missing {case}")
                source.write_text(version)
            for cwd, cmd in (reversed(commands) if i % 2 else commands):
                samples[cmd[0]].append(measure(cwd, cmd))
        for tool, times in samples.items():
            raw = ", ".join(f"{t:.2f}" for t in times)
            print(f"{action} / {case} / {tool} median {median(times):.2f} ms [{raw}]")

    if action == "test":
        # Verify an incorrect result invalidates the cached success.
        source.write_text(original.replace('format!("{host}:{port}")', 'host.to_owned()'))
        for cwd, cmd in commands:
            result = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True)
            output = result.stdout + result.stderr
            if (
                result.returncode == 0
                or "test result: FAILED" not in output
                or "rpc_host_labels_exclude_credentials_and_support_ip_addresses" not in output
            ):
                raise SystemExit(f"Expected the host label test to fail\n{output}")
            print(f"{cmd[0]} detected the missing port")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["check", "test"])
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as directory:
        bench(Path(directory), args.action)
