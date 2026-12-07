"""WebAssembly determinism checks across runtimes and settings.

    python3 run.py <wazero runner> <node>

Lines starting with PASS or FAIL hold only values that must be the same on every
machine, so the output of two machines can be compared directly. INFO lines may differ.
"""

import subprocess
import sys
import tempfile
from pathlib import Path

from programs import DEPTH, FORBIDDEN, INDIRECT, SAMPLES, TRAPS, UNBOUNDED, dense, heavy

WZ, NODE = sys.argv[1], sys.argv[2]
BRIDGE = ["profile-bridge.mjs"]  # relative: run from this folder
CALL_DEPTH = 500  # LIMITS.callDepth in backend/src/wasm-profile.ts
LIMITED_STACK = 4194304  # the stack setting of backend/src/wasm-executor.ts
TMP = Path(tempfile.mkdtemp())
FUEL_CEILING = 10**9
STACK_BYTES = 524288

BASE = [
    "-C", "cache=n",
    "-W", "nan-canonicalization=y",
    "-W", "threads=n",
    "-W", "relaxed-simd=n",
    "-W", f"max-wasm-stack={STACK_BYTES}",
    "-O", "memory-init-cow=n",
]
WASMTIME = {
    "cranelift-O2": [],
    "cranelift-O0": ["-O", "opt-level=0"],
    "pulley": ["--target", "pulley64"],
}
WAZERO = ["wazero-compiler", "wazero-interpreter"]

TRAP_TEXT = {
    "all fuel consumed": "out-of-fuel",
    "call stack exhausted": "stack-limit",
    "stack overflow": "stack-limit",
    "`unreachable`": "trap:unreachable",
    "wasm error: unreachable": "trap:unreachable",
    "integer divide by zero": "trap:divide-by-zero",
    "integer overflow": "trap:integer-overflow",
    "out of bounds memory access": "trap:out-of-bounds",
}


def classify(text, returncode):
    for needle, status in TRAP_TEXT.items():
        if needle in text:
            return status
    # Anything else (signal, crash, bad flag) is a host failure, never a result.
    return f"host-error rc={returncode}: {text.strip()[-200:]}"


def compile_wat(name, wat):
    src, out = TMP / f"{name}.wat", TMP / f"{name}.wasm"
    src.write_text(wat)
    subprocess.run(["wasm-tools", "parse", str(src), "-o", str(out)], check=True)
    return out


def run(config, wasm, args=(), fuel=FUEL_CEILING, stack=STACK_BYTES):
    """Returns (status, output)."""
    args = [str(a) for a in args]
    if config in WASMTIME:
        cmd = ["wasmtime", "run", *BASE, *WASMTIME[config], "-W", f"fuel={fuel}", "-W", f"max-wasm-stack={stack}",
               "--invoke", "f", str(wasm), *args]
    else:
        cmd = [WZ, config.split("-")[1], str(wasm), "f", *args]
    p = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
    if config in WASMTIME:
        if p.returncode == 0:
            return "ok", p.stdout.strip()
        return classify(p.stderr, p.returncode), ""
    word, _, rest = p.stdout.strip().partition(" ")
    if p.returncode == 0 and word == "ok":
        return "ok", rest
    return classify(rest or p.stderr, p.returncode), ""


def highest_failing(passes, low, high):
    """Largest n in [low, high) with passes(n) false, given passes is monotonic and passes(high)."""
    assert passes(high), "ceiling too low"
    while high - low > 1:
        mid = (low + high) // 2
        low, high = (low, mid) if passes(mid) else (mid, high)
    return low


failures = []


def check(test, ok, line):
    print(f"{'PASS' if ok else 'FAIL'} {test} {line}")
    if not ok:
        failures.append(test)


samples = {name: (compile_wat(name, wat), args) for name, (wat, _, args) in SAMPLES.items()}
# Fuel need of every sample under every Wasmtime configuration .
need, out = {}, {}
for name, (wasm, args) in samples.items():
    for c in WASMTIME:
        need[name, c] = 1 + highest_failing(lambda f: run(c, wasm, args, f)[0] == "ok", 0, FUEL_CEILING)
        out[name, c] = run(c, wasm, args, need[name, c])

# 100 runs at the exact fuel need and 100 at one unit less, one configuration.
for name, (wasm, args) in samples.items():
    n = need[name, "cranelift-O2"]
    enough = {run("cranelift-O2", wasm, args, n) for _ in range(100)}
    short = {run("cranelift-O2", wasm, args, n - 1) for _ in range(100)}
    check("repeat", len(enough) == 1 and next(iter(enough))[0] == "ok" and short == {("out-of-fuel", "")},
          f"{name}: output={sorted(enough)} fuel={n}, one less={sorted(short)}")

# Compiler against the Pulley interpreter, then against wazero.
for name, (wasm, args) in samples.items():
    reference = out[name, "cranelift-O2"]
    check("backends", out[name, "pulley"] == reference and out[name, "cranelift-O0"] == reference,
          f"{name}: " + ", ".join(f"{c}={out[name, c]}" for c in WASMTIME))
    wz = {c: run(c, wasm, args) for c in WAZERO}
    check("wazero", all(r == reference for r in wz.values()), f"{name}: wasmtime={reference} {wz}")

# Same fuel boundary on every Wasmtime configuration. wazero has no fuel.
for name in samples:
    values = {c: need[name, c] for c in WASMTIME}
    check("fuel", len(set(values.values())) == 1, f"{name}: {values}")

# Unbounded recursion stops everywhere. How deep a finite one goes depends on the host.
unbounded = compile_wat("unbounded", UNBOUNDED)
results = {c: run(c, unbounded)[0] for c in [*WASMTIME, *WAZERO]}
check("stack", set(results.values()) == {"stack-limit"}, f"unbounded: {results}")
depth = compile_wat("depth", DEPTH)
deepest = {}
for c in [*WASMTIME, *WAZERO]:
    def too_deep(n):
        status = run(c, depth, [n])[0]
        assert status in ("ok", "stack-limit"), (c, n, status)
        return status != "ok"
    ceiling = 50_000_000
    # highest_failing finds the last n where too_deep is false, that is the deepest success.
    deepest[c] = highest_failing(too_deep, 0, ceiling) if too_deep(ceiling) else f">={ceiling}"
print(f"INFO deepest recursion without the limiter, which is why it exists: {deepest}")

# Traps.
for name, (wat, expected) in TRAPS.items():
    wasm = compile_wat(name, wat)
    results = {c: run(c, wasm)[0] for c in [*WASMTIME, *WAZERO]}
    check("traps", set(results.values()) == {expected}, f"{name}: {results}")


def bridge(mode, wasm):
    return subprocess.run([NODE, *BRIDGE, mode], input=wasm.read_bytes(), capture_output=True, timeout=120)


def limited(wasm):
    p = bridge("instrument", wasm)
    assert p.returncode == 0, (wasm.name, p.stderr)
    out = wasm.with_suffix(".limited.wasm")
    out.write_bytes(p.stdout)
    subprocess.run(["wasm-tools", "validate", "--features=wasm1,-floats", str(out)], check=True)
    return out


# The backend checker rejects the forbidden programs and accepts the samples.
for name, wat in FORBIDDEN.items():
    p = bridge("check", compile_wat(name, wat))
    check("profile", p.returncode == 1, f"{name}: {p.stderr.decode() or 'ACCEPTED'}")
for name, (wasm, _) in samples.items():
    check("profile", bridge("check", wasm).returncode == 0, f"accepts {name}")

configs = [*WASMTIME, *WAZERO]


def at(config, wasm, args=()):
    return run(config, wasm, args, stack=LIMITED_STACK)


# With the limiter, every configuration stops at the same depth, by a trap.
results = {c: at(c, limited(unbounded))[0] for c in configs}
check("limiter", set(results.values()) == {"trap:unreachable"}, f"unbounded: {results}")
# Each program makes n + 1 nested calls for argument n, so CALL_DEPTH - 1 is the last success.
for name, wat in {"direct": DEPTH, "indirect": INDIRECT, "heavy-frame": heavy(140), "dense-frame": dense(320)}.items():
    wasm = limited(compile_wat(name, wat))
    last = {c: at(c, wasm, [CALL_DEPTH - 1])[0] for c in configs}
    over = {c: at(c, wasm, [CALL_DEPTH])[0] for c in configs}
    far = {c: at(c, wasm, [10**6])[0] for c in configs}
    check("limiter", set(last.values()) == {"ok"} and set(over.values()) == {"trap:unreachable"}
          and set(far.values()) == {"trap:unreachable"},
          f"{name}: depth {CALL_DEPTH}={sorted(set(last.values()))}, one more={sorted(set(over.values()))}, far={sorted(set(far.values()))}")
# The limiter must not change outputs, and fuel must still agree between configurations.
for name, (wasm, args) in samples.items():
    wrapped = limited(wasm)
    outputs = {c: at(c, wrapped, args) for c in configs}
    fuel = {c: 1 + highest_failing(lambda f: run(c, wrapped, args, f, LIMITED_STACK)[0] == "ok", 0, FUEL_CEILING)
            for c in WASMTIME}
    check("limiter", set(outputs.values()) == {out[name, "cranelift-O2"]} and len(set(fuel.values())) == 1,
          f"{name}: same output={set(outputs.values()) == {out[name, 'cranelift-O2']}}, fuel={fuel} (without limiter {need[name, 'cranelift-O2']})")

print(f"failed checks: {len(failures)} ({', '.join(sorted(set(failures))) or 'none'})")
sys.exit(1 if failures else 0)
