// Checks a task program against a restricted profile and adds a deterministic
// call-depth limit. PROVISIONAL: the profile is a draft, and every number in
// LIMITS is a placeholder.
//
// The checker is an allowlist: a section, type or instruction it does not know is
// rejected. Only integer WebAssembly 1.0 gets through.

export const LIMITS = {
  moduleBytes: 65536,
  functions: 64,
  localsPerFunction: 64, // parameters included
  params: 16,
  bodyBytes: 1024, // also bounds the operand stack, and so the native frame size
  globals: 64,
  tableElements: 64,
  memoryPages: 16,
  callDepth: 500,
};

export class ProfileError extends Error {}

const I32 = 0x7f;
const I64 = 0x7e;

export interface FunctionType {
  params: number[];
  results: number[];
}

export interface CheckedModule {
  types: FunctionType[];
  /** Type index of each function. */
  functions: number[];
  bodies: Uint8Array[];
  globals: number;
  exports: { name: string; kind: number; index: number }[];
  /** Known sections as read, by id. Custom sections are dropped. */
  sections: Map<number, Uint8Array>;
}

function fail(reason: string): never {
  throw new ProfileError(reason);
}

class Reader {
  #bytes: Uint8Array;
  #at = 0;
  constructor(bytes: Uint8Array) {
    this.#bytes = bytes;
  }
  get done(): boolean {
    return this.#at >= this.#bytes.length;
  }
  byte(): number {
    return this.done ? fail('truncated module') : this.#bytes[this.#at++];
  }
  take(length: number): Uint8Array {
    if (this.#at + length > this.#bytes.length) fail('truncated module');
    return this.#bytes.subarray(this.#at, (this.#at += length));
  }
  /** Unsigned LEB128. */
  u32(): number {
    let value = 0;
    for (let shift = 0; shift < 35; shift += 7) {
      const b = this.byte();
      value += (b & 0x7f) * 2 ** shift;
      if (b < 0x80) return value;
    }
    return fail('integer too long');
  }
  /** Steps over a LEB128 value that is not needed. */
  skip(): void {
    for (let n = 0; n < 10; n++) if (this.byte() < 0x80) return;
    fail('integer too long');
  }
  vector<T>(limit: number, what: string, item: () => T): T[] {
    const count = this.u32();
    if (count > limit) fail(`too many ${what}`);
    return Array.from({ length: count }, item);
  }
}

function integerType(r: Reader): number {
  const type = r.byte();
  return type === I32 || type === I64 ? type : fail('only i32 and i64 are allowed');
}

function constantExpression(r: Reader): void {
  const op = r.byte();
  if (op !== 0x41 && op !== 0x42) fail('only integer constant expressions are allowed');
  r.skip();
  if (r.byte() !== 0x0b) fail('only integer constant expressions are allowed');
}

const between = (op: number, low: number, high: number) => op >= low && op <= high;

function instructions(r: Reader): void {
  while (!r.done) {
    const op = r.byte();
    // No immediate: control, drop, select, integer comparison, arithmetic and conversion.
    if (op === 0x00 || op === 0x01 || op === 0x05 || op === 0x0b || op === 0x0f || op === 0x1a || op === 0x1b
      || between(op, 0x45, 0x5a) || between(op, 0x67, 0x8a) || op === 0xa7 || op === 0xac || op === 0xad) continue;
    if (between(op, 0x02, 0x04)) { // block, loop, if
      const type = r.byte();
      if (type !== 0x40 && type !== I32 && type !== I64) fail('block type not allowed');
    } else if (op === 0x0c || op === 0x0d || op === 0x10 || between(op, 0x20, 0x24) || op === 0x41 || op === 0x42) {
      r.skip(); // branch, call, variable, constant
    } else if (op === 0x0e) { // br_table
      const targets = r.u32();
      for (let n = 0; n <= targets; n++) r.skip();
    } else if (op === 0x11) { // call_indirect
      r.skip();
      if (r.byte() !== 0) fail('only table 0 is allowed');
    } else if (op === 0x28 || op === 0x29 || between(op, 0x2c, 0x37) || between(op, 0x3a, 0x3e)) { // integer load, store
      r.skip();
      r.skip();
    } else if (op === 0x3f) { // memory.size
      if (r.byte() !== 0) fail('only memory 0 is allowed');
    } else {
      fail(`instruction 0x${op.toString(16)} is not allowed`); // includes floats and memory.grow
    }
  }
}

export function checkProgram(program: Uint8Array): CheckedModule {
  if (program.length > LIMITS.moduleBytes) fail('module too large');
  // Type correctness and structure come from the engine. The rules below only narrow it.
  if (!WebAssembly.validate(program as BufferSource)) fail('not a valid module');
  const module: CheckedModule = { types: [], functions: [], bodies: [], globals: 0, exports: [], sections: new Map() };
  const all = new Reader(program);
  all.take(8); // magic and version, already validated
  while (!all.done) {
    const id = all.byte();
    const content = all.take(all.u32());
    if (id === 0) continue;
    module.sections.set(id, content);
    const r = new Reader(content);
    if (id === 1) {
      module.types = r.vector(LIMITS.functions, 'types', () => {
        if (r.byte() !== 0x60) fail('only function types are allowed');
        const params = r.vector(LIMITS.params, 'parameters', () => integerType(r));
        return { params, results: r.vector(1, 'results', () => integerType(r)) };
      });
    } else if (id === 2) {
      if (r.u32() !== 0) fail('imports are not allowed');
      module.sections.delete(id);
    } else if (id === 3) {
      module.functions = r.vector(LIMITS.functions, 'functions', () => r.u32());
    } else if (id === 4) {
      r.vector(1, 'tables', () => {
        if (r.byte() !== 0x70) fail('table type not allowed');
        const flags = r.byte();
        if (flags > 1) fail('table limits not allowed');
        if (r.u32() > LIMITS.tableElements) fail('table too large');
        if (flags === 1) r.skip();
      });
    } else if (id === 5) {
      r.vector(1, 'memories', () => {
        if (r.byte() !== 1) fail('memory maximum must equal initial size');
        const initial = r.u32();
        if (r.u32() !== initial) fail('memory maximum must equal initial size');
        if (initial > LIMITS.memoryPages) fail('memory too large');
      });
    } else if (id === 6) {
      module.globals = r.vector(LIMITS.globals, 'globals', () => {
        integerType(r);
        r.byte(); // mutability
        constantExpression(r);
      }).length;
    } else if (id === 7) {
      module.exports = r.vector(LIMITS.functions, 'exports', () => {
        const name = Buffer.from(r.take(r.u32())).toString('utf8');
        return { name, kind: r.byte(), index: r.u32() };
      });
    } else if (id === 9 || id === 11) { // element and data segments, 1.0 form only
      r.vector(1024, 'segments', () => {
        if (r.u32() !== 0) fail('segment form not allowed');
        constantExpression(r);
        if (id === 11) r.take(r.u32());
        else r.vector(LIMITS.tableElements, 'table entries', () => r.u32());
      });
    } else if (id === 10) {
      let index = 0;
      module.bodies = r.vector(LIMITS.functions, 'functions', () => {
        const body = r.take(r.u32());
        if (body.length > LIMITS.bodyBytes) fail('function body too large');
        const code = new Reader(body);
        let locals = module.types[module.functions[index++]].params.length;
        code.vector(LIMITS.localsPerFunction, 'local groups', () => {
          locals += code.u32();
          integerType(code);
        });
        if (locals > LIMITS.localsPerFunction) fail('too many locals');
        instructions(code);
        return body;
      });
    } else {
      fail(id === 8 ? 'a start function is not allowed' : `section ${id} is not allowed`);
    }
  }
  return module;
}

function u32(value: number): number[] {
  const out = [];
  do {
    const low = value % 128;
    value = Math.floor(value / 128);
    out.push(value ? low | 0x80 : low);
  } while (value);
  return out;
}

/** Signed LEB128 of a non-negative number. */
function s32(value: number): number[] {
  const out = [];
  for (;;) {
    const low = value & 0x7f;
    value >>>= 7;
    if (value === 0 && (low & 0x40) === 0) return [...out, low];
    out.push(low | 0x80);
  }
}

const sized = (bytes: ArrayLike<number>) => [...u32(bytes.length), ...Array.from(bytes)];
const vector = (items: ArrayLike<number>[]) => [...u32(items.length), ...items.flatMap((item) => Array.from(item))];

/**
 * Returns the checked program with at most `depth` of its functions active at once.
 * Function i becomes a wrapper that counts, and its body moves to index n + i. Every
 * existing call, table entry and export names an index below n, so all of them go
 * through a wrapper without rewriting instructions. Going over the limit is an
 * `unreachable` trap. The counter is a new global that the original code cannot name.
 */
export function limitCallDepth(program: Uint8Array, depth = LIMITS.callDepth): Buffer {
  const { types, functions, bodies, globals, sections } = checkProgram(program);
  const n = functions.length;
  const counter = u32(globals);
  const wrappers = functions.map((type, i) => sized([
    0x00, // no locals
    0x23, ...counter, 0x41, ...s32(depth), 0x4f, 0x04, 0x40, 0x00, 0x0b, // if counter >= depth: unreachable
    0x23, ...counter, 0x41, 0x01, 0x6a, 0x24, ...counter, // counter += 1
    ...types[type].params.flatMap((_, p) => [0x20, ...u32(p)]),
    0x10, ...u32(n + i),
    0x23, ...counter, 0x41, 0x01, 0x6b, 0x24, ...counter, // counter -= 1
    0x0b,
  ]));
  const out = new Map<number, ArrayLike<number>>(sections);
  const oldGlobals = sections.get(6);
  const entries = oldGlobals ? oldGlobals.subarray(u32(globals).length) : [];
  out.set(6, [...u32(globals + 1), ...entries, I32, 0x01, 0x41, 0x00, 0x0b]);
  if (n > 0) {
    const typeIndices = functions.map((type) => u32(type));
    out.set(3, vector([...typeIndices, ...typeIndices]));
    out.set(10, vector([...wrappers, ...bodies.map((body) => sized(body))]));
  }
  const ordered = [...out].sort(([a], [b]) => a - b);
  return Buffer.from([...program.subarray(0, 8), ...ordered.flatMap(([id, content]) => [id, ...sized(content)])]);
}
