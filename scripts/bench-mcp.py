"""Linux prepared MCP cold-process benchmark. Run from a built checkout."""
import hashlib
import json
import os
from pathlib import Path
import platform
import statistics
import subprocess
import tempfile
import time

CLI = ["node", "packages/cli/dist/main.js"]
SERVER = ["node", "packages/mcp/dist/main.js"]
FIXTURE = Path("fixtures/PowerCollections.chm")


def measure(target, copies):
    start = time.monotonic()
    with subprocess.Popen(
        SERVER + [target], env={**os.environ, "CHM_MD_MCP_DIAGNOSTICS": "1"},
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True
    ) as process:
        def send(method, params, request_id=None):
            req = dict(jsonrpc="2.0", method=method, params=params)
            if request_id:
                req["id"] = request_id
            print(json.dumps(req), file=process.stdin, flush=True)
            if request_id:
                return json.loads(process.stdout.readline())["result"]

        send("initialize", dict(clientInfo=dict(name="bench", version="1"),
                                capabilities={}, protocolVersion="2025-06-18"), 1)
        send("notifications/initialized", {})
        response = send("tools/call", dict(name="search", arguments=dict(query="Algorithms")), 2)
        hits = json.loads(response["content"][0]["text"])["items"]
        elapsed = time.monotonic() - start
        status = Path(f"/proc/{process.pid}/status").read_text()
        peak = int(next(s for s in status.splitlines() if s.startswith("VmHWM")).split()[1]) / 1024
        process.stdin.close()
        assert process.wait(timeout=10) == 0
        info = json.loads(process.stderr.read())
        print(target.name, elapsed, peak, len(hits), info, flush=True)
        assert hits and info["prepared"] and info["topics"] == 830 * copies
        if copies == 10:
            assert sorted(info["roots"]) == [f"pc{i}" for i in range(10)]
        else:
            assert info["roots"] == ["html"]
        return elapsed, peak


def benchmark(target, copies, seconds, mib):
    command = CLI + ["prepare-mcp", target]
    print(*command, flush=True)
    start = time.monotonic()
    subprocess.run(command, check=True)
    print("Preparation seconds", time.monotonic() - start, flush=True)
    times, peaks = zip(*(measure(target, copies) for _ in range(3)))
    print("Median seconds and MiB", statistics.median(times), statistics.median(peaks), flush=True)
    if statistics.median(times) > seconds or statistics.median(peaks) > mib:
        raise SystemExit("Prepared startup budget exceeded")


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("Enable Python assertions for benchmark validation")
    print(platform.platform(), next(line for line in Path("/proc/cpuinfo").read_text().splitlines()
                                    if line.startswith("model name")), subprocess.check_output(["node", "-v"]))
    assert hashlib.sha256(FIXTURE.read_bytes()).hexdigest() == "f420bb417b6a7650738a56d6d1efe8f6dfe3ddc7f08f6fb66c45bc478771ae4c"
    with tempfile.TemporaryDirectory() as directory:
        project = Path(directory) / "project"
        subprocess.run(CLI + ["convert", FIXTURE, "-o", project, "--no-lint"], check=True)
        benchmark(project, 1, 1, 200)
        workspace = Path(directory) / "ten.json"
        workspace.write_text(json.dumps(dict(title="Ten copies", collections=[
            dict(title=str(i), id=f"pc{i}", source="project", kind="project") for i in range(10)
        ])))
        benchmark(workspace, 10, 5, 500)
