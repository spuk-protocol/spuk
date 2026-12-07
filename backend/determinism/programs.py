"""Test programs for the determinism checks, as WebAssembly text."""

# name: (wat, exported function, arguments)
SAMPLES = {
    "mix": ("""(module (func (export "f") (param i32 i32) (result i64) (local i64 i32)
      local.get 0 i64.extend_i32_u local.set 2
      loop
        local.get 2 i64.const 0x100000001b3 i64.mul local.get 3 i64.extend_i32_u i64.xor
        i64.const 13 i64.rotl local.set 2
        local.get 3 i32.const 1 i32.add local.tee 3 local.get 1 i32.lt_u br_if 0
      end
      local.get 2))""", "f", [7, 100000]),
    "mem": ("""(module (memory 1 1) (func (export "f") (param i32) (result i32) (local i32 i32)
      loop
        local.get 1 i32.const 16383 i32.and i32.const 4 i32.mul
        local.get 1 i32.const 0x9e3779b1 i32.mul i32.store
        local.get 1 i32.const 1 i32.add local.tee 1 local.get 0 i32.lt_u br_if 0
      end
      i32.const 0 local.set 1
      loop
        local.get 2 local.get 1 i32.const 4 i32.mul i32.load i32.add local.set 2
        local.get 1 i32.const 1 i32.add local.tee 1 i32.const 16384 i32.lt_u br_if 0
      end
      local.get 2))""", "f", [50000]),
    "fib": ("""(module (func $f (export "f") (param i32) (result i32)
      local.get 0 i32.const 2 i32.lt_u
      if (result i32) local.get 0
      else local.get 0 i32.const 1 i32.sub call $f local.get 0 i32.const 2 i32.sub call $f i32.add
      end))""", "f", [20]),
    "bits": ("""(module (func (export "f") (param i32) (result i32) (local i32 i32)
      loop
        local.get 2 local.get 1 i32.clz i32.add local.get 1 i32.popcnt i32.add
        local.get 1 i32.const 7 i32.rem_u i32.add local.get 1 i32.const 3 i32.div_u i32.xor
        i32.const 5 i32.rotr local.set 2
        local.get 1 i32.const 1 i32.add local.tee 1 local.get 0 i32.lt_u br_if 0
      end
      local.get 2))""", "f", [100000]),
}

# name: (wat, expected status)
TRAPS = {
    "unreachable": ('(module (func (export "f") unreachable))', "trap:unreachable"),
    "div_zero": ('(module (func (export "f") (result i32) i32.const 1 i32.const 0 i32.div_u))', "trap:divide-by-zero"),
    "div_overflow": ('(module (func (export "f") (result i32) i32.const 0x80000000 i32.const -1 i32.div_s))', "trap:integer-overflow"),
    "out_of_bounds": ('(module (memory 1 1) (func (export "f") (result i32) i32.const 65536 i32.load))', "trap:out-of-bounds"),
}

UNBOUNDED = '(module (func $f (export "f") (result i32) call $f))'

DEPTH = """(module (func $f (export "f") (param i32) (result i32)
  local.get 0 i32.eqz
  if (result i32) i32.const 0
  else local.get 0 i32.const 1 i32.sub call $f i32.const 1 i32.add
  end))"""

# Mutual recursion through a table, so the limit must also count indirect calls.
INDIRECT = """(module (type $t (func (param i32) (result i32))) (table 2 2 funcref) (elem (i32.const 0) $a $b)
  (func $a (export "f") (type $t)
    local.get 0 i32.eqz
    if (result i32) i32.const 0
    else local.get 0 i32.const 1 i32.sub i32.const 1 call_indirect (type $t) i32.const 1 i32.add end)
  (func $b (type $t)
    local.get 0 i32.eqz
    if (result i32) i32.const 0
    else local.get 0 i32.const 1 i32.sub i32.const 0 call_indirect (type $t) i32.const 1 i32.add end))"""


def heavy(live):
    """A large native frame: `live` loaded values must survive the recursive call."""
    loads = " ".join(f"i32.const 0 i64.load offset={8 * i}" for i in range(live))
    return f"""(module (memory 1 1) (func $f (export "f") (param i32) (result i64) (local {"i64 " * 63})
      local.get 0 i32.eqz
      if (result i64) i64.const 0
      else {loads} local.get 0 i32.const 1 i32.sub call $f {"i64.add " * live}
      end))"""


def dense(live):
    """The most live values per byte found: two bytes to load, one to add."""
    return f"""(module (global $g (mut i64) (i64.const 1)) (func $f (export "f") (param i32) (result i64) (local {"i64 " * 63})
      local.get 0 i32.eqz
      if (result i64) i64.const 0
      else {"global.get $g " * live} local.get 0 i32.const 1 i32.sub call $f {"i64.add " * live}
      end))"""


# name: wat. Every one must be rejected before execution.
FORBIDDEN = {
    "import": '(module (import "wasi_snapshot_preview1" "clock_time_get" (func (param i32 i64 i32) (result i32))))',
    "float": "(module (func (param f32)))",
    "shared_memory": "(module (memory 1 1 shared))",
    "relaxed_simd": "(module (func (param v128 v128) (result v128) local.get 0 local.get 1 i8x16.relaxed_swizzle))",
    "no_memory_max": "(module (memory 1))",
    "max_above_initial": "(module (memory 1 2))",
    "memory_grow": "(module (memory 1 1) (func (result i32) i32.const 1 memory.grow))",
    "table_grow": "(module (table 1 1 funcref) (func (result i32) ref.null func i32.const 1 table.grow 0))",
    "too_big": '(module (memory 2 2) (data (i32.const 0) "' + "a" * 70000 + '"))',
    "too_many_functions": "(module " + "(func) " * 65 + ")",
    "too_many_locals": "(module (func (local " + "i32 " * 65 + ")))",
}
