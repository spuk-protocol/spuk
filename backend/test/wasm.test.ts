import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createApi } from '../src/api.ts';
import { DevCanaries } from '../src/dev-canary.ts';
import { DevContentStore } from '../src/dev-content-store.ts';
import { devCommitments } from '../src/dev-providers.ts';
import { DevState } from '../src/dev-state.ts';
import type { Persistence } from '../src/dev-state.ts';
import type { OpeningStore, StoredOpening } from '../src/opening-store.ts';
import { SpukClient, ValidatorAgent } from '../src/sdk.ts';
import { WasmtimeExecutor, programHashOf, wslPath } from '../src/wasm-executor.ts';
import type { WasmtimeOptions } from '../src/wasm-executor.ts';
import { LIMITS, ProfileError, checkProgram, limitCallDepth } from '../src/wasm-profile.ts';
import { ValidatorWorker } from '../src/worker.ts';
import type { StepReport } from '../src/worker.ts';

// A very small module writer, so the tests need no WebAssembly toolchain.
const leb = (n: number): number[] => (n < 128 ? [n] : [(n % 128) | 128, ...leb(Math.floor(n / 128))]);
const sized = (b: number[]) => [...leb(b.length), ...b];
const vec = (items: number[][]) => [...leb(items.length), ...items.flat()];
const section = (id: number, content: number[]) => [id, ...sized(content)];
const I32 = 0x7f;
const I64 = 0x7e;

interface Spec {
  params?: number[];
  results?: number[];
  locals?: [number, number][];
  code: number[];
  extra?: Record<number, number[]>;
}

/** One function, exported as "run". */
function build({ params = [], results = [I32], locals = [], code, extra = {} }: Spec): Buffer {
  const sections: Record<number, number[]> = {
    1: vec([[0x60, ...sized(params), ...sized(results)]]),
    3: vec([[0]]),
    7: vec([[...sized([...Buffer.from('run')]), 0x00, 0x00]]),
    10: vec([sized([...vec(locals.map(([count, type]) => [...leb(count), type])), ...code, 0x0b])]),
    ...extra,
  };
  const body = Object.entries(sections).sort(([a], [b]) => Number(a) - Number(b)).flatMap(([id, c]) => section(Number(id), c));
  return Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, ...body]);
}

// run(n): n + 1 nested calls, returns n.
const recurse = build({
  params: [I32],
  code: [0x20, 0, 0x45, 0x04, I32, 0x41, 0, 0x05, 0x20, 0, 0x41, 1, 0x6b, 0x10, 0, 0x41, 1, 0x6a, 0x0b],
});
const add = build({ params: [I32, I32], code: [0x20, 0, 0x20, 1, 0x6a] });
const trapping = build({ code: [0x00] });
const forever = build({ results: [], code: [0x03, 0x40, 0x0c, 0, 0x0b] });

const runInNode = async (program: Buffer, ...args: number[]) => {
  const { instance } = await WebAssembly.instantiate(program as BufferSource);
  return (instance.exports.run as (...a: number[]) => number)(...args);
};

const canaryState = (persistence?: Persistence) => new DevState({
  scheme: devCommitments, selector: { select: (_id, e, n) => e.slice(0, n) },
  windows: { commitWindowBlocks: 5, revealWindowBlocks: 5, challengeWindowBlocks: 5 }, validators: Array.from({ length: 35 }, (_, i) => `v${i + 1}`),
}, persistence);

/** A stand-in that adds the two inputs, so these tests need no Wasmtime. */
function canaries(state: DevState, perMille: number, fail = () => false) {
  const inputs = new Map<string, bigint[]>();
  return new DevCanaries({
    state, perMille, random: () => 0,
    content: {
      loadProgram: async (hash) => (hash === 'constant' ? trapping : add),
      putInput: async (values) => {
        const ref = `input-${inputs.size}`;
        inputs.set(ref, values);
        return ref;
      },
    },
    executor: {
      execute: async ({ programHash, encryptedInputRef }) => {
        if (fail()) throw new Error('runtime down');
        const [a, b] = inputs.get(encryptedInputRef) ?? [];
        return Buffer.from(programHash === 'constant' ? 'trap' : `ok:${BigInt.asIntN(32, a + b)}`);
      },
    },
  });
}

test('canaries: a program with guessable answers is refused', async () => {
  const generator = canaries(canaryState(), 1000);
  await assert.rejects(generator.admit('constant'), /too easy to guess/);
  await assert.rejects(generator.tick(), /no canary program/);
});

test('canaries: one is posted for a real task, and a wrong pair is slashed when it closes', async () => {
  const state = canaryState();
  const generator = canaries(state, 1000);
  await generator.admit('sum');
  const real = state.post({ programHash: 'sum', encryptedInputRef: 'real', amount: 7n });
  await generator.tick();
  await generator.tick(); // a canary draws no canary of its own
  const [, canary, ...rest] = state.engine.tasks();
  assert.deepEqual(rest, []);
  assert.equal(canary.amount, 7n);
  assert.equal(state.engine.get(real).canary, undefined);

  const salt = Buffer.alloc(32, 4);
  const lazy = Buffer.from('ok:0');
  for (const v of ['v1', 'v2', 'v3']) state.commit(canary.id, v, devCommitments.validator(lazy, salt, v));
  for (const v of ['v1', 'v2', 'v3']) state.reveal(canary.id, v, lazy, salt);
  state.advance(6);
  await generator.tick();
  assert.deepEqual(state.engine.get(canary.id).slashes.map((s) => s.reason), ['wrong_canary', 'wrong_canary', 'wrong_canary']);
});

test('canaries: rate zero posts none, and a failed run is tried again', async () => {
  const off = canaryState();
  const none = canaries(off, 0);
  await none.admit('sum');
  off.post({ programHash: 'sum', encryptedInputRef: 'real', amount: 1n });
  await none.tick();
  assert.equal(off.engine.tasks().length, 1);

  let down = false;
  const state = canaryState();
  const generator = canaries(state, 1000, () => down);
  await generator.admit('sum');
  state.post({ programHash: 'sum', encryptedInputRef: 'real', amount: 1n });
  down = true;
  await assert.rejects(generator.tick(), /runtime down/);
  down = false;
  await generator.tick();
  assert.equal(state.engine.tasks().length, 2);
});

test('canaries: one still open at a restart is checked afterwards', async () => {
  const root = await mkdtemp(join(tmpdir(), 'spuk-canary-state-'));
  try {
    const persistence = { path: join(root, 'state'), key: Buffer.alloc(32, 8) };
    const before = canaryState(persistence);
    const generator = canaries(before, 1000);
    await generator.admit('sum');
    before.post({ programHash: 'sum', encryptedInputRef: 'real', amount: 1n });
    await generator.tick();
    const [[id]] = before.unopenedCanaries();

    const restored = canaryState(persistence);
    const next = canaries(restored, 1000);
    await next.admit('sum');
    const lazy = Buffer.from('ok:0');
    const salt = Buffer.alloc(32, 4);
    for (const v of ['v1', 'v2', 'v3']) restored.commit(id, v, devCommitments.validator(lazy, salt, v));
    for (const v of ['v1', 'v2', 'v3']) restored.reveal(id, v, lazy, salt);
    restored.advance(6);
    await next.tick();
    assert.equal(restored.engine.get(id).slashes.length, 3);
    assert.deepEqual(restored.unopenedCanaries(), []);
    assert.deepEqual(canaryState(persistence).unopenedCanaries(), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('the profile rejects what it does not allow', () => {
  const rejected: Record<string, Buffer> = {
    'float parameter': build({ params: [0x7d], results: [], code: [] }),
    'float instruction': build({ code: [0x43, 0, 0, 0, 0, 0x1a, 0x41, 0] }),
    'memory without maximum': build({ code: [0x41, 0], extra: { 5: vec([[0x00, 1]]) } }),
    'memory that can grow': build({ code: [0x41, 0], extra: { 5: vec([[0x01, 1, 2]]) } }),
    'too much memory': build({ code: [0x41, 0], extra: { 5: vec([[0x01, LIMITS.memoryPages + 1, LIMITS.memoryPages + 1]]) } }),
    'memory.grow': build({ code: [0x41, 1, 0x40, 0], extra: { 5: vec([[0x01, 1, 1]]) } }),
    'sign extension (after 1.0)': build({ code: [0x41, 0, 0xc0] }),
    'start function': build({ results: [], code: [], extra: { 8: [0] } }),
    import: build({ code: [0x41, 0], extra: { 2: vec([[...sized([0x65]), ...sized([0x66]), 0x00, 0x00]]) } }),
    'too many locals': build({ code: [0x41, 0], locals: [[LIMITS.localsPerFunction + 1, I64]] }),
    'body too large': build({ code: [...Array(LIMITS.bodyBytes).fill(0x01), 0x41, 0] }),
    'not a module': Buffer.from('hello'),
  };
  for (const [name, program] of Object.entries(rejected)) {
    assert.throws(() => checkProgram(program), ProfileError, name);
  }
  for (const program of [recurse, add, trapping, forever]) checkProgram(program);
});

test('the limiter allows exactly the given depth, and keeps results', async () => {
  const limited = limitCallDepth(recurse, 10);
  assert.ok(WebAssembly.validate(limited as BufferSource));
  assert.equal(await runInNode(limited, 9), 9); // 10 nested calls
  await assert.rejects(runInNode(limited, 10), WebAssembly.RuntimeError);
  assert.equal(await runInNode(limitCallDepth(add), 2, 3), 5);
});

test('the limiter counter returns to zero, and does not disturb existing globals', async () => {
  // global 0 is mutable i32 = 40; run() adds 2 to it and returns it.
  const program = build({
    code: [0x23, 0, 0x41, 2, 0x6a, 0x24, 0, 0x23, 0],
    extra: { 6: vec([[I32, 0x01, 0x41, 40, 0x0b]]) },
  });
  const { instance } = await WebAssembly.instantiate(limitCallDepth(program, 1) as BufferSource);
  const run = instance.exports.run as () => number;
  assert.deepEqual([run(), run(), run()], [42, 44, 46]); // depth 1 still allows repeated calls
});

test('a Windows path is translated for WSL', () => {
  assert.equal(wslPath('C:\\a b\\c.wasm'), '/mnt/c/a b/c.wasm');
  assert.throws(() => wslPath('\\\\server\\share\\c.wasm'));
});

test('mutated programs are refused cleanly or become valid limited modules', () => {
  let seed = 1; // fixed, so a failure can be repeated
  const below = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  const corpus = [recurse, add, trapping, forever];
  let accepted = 0;
  for (let round = 0; round < 20_000; round++) {
    const bytes = [...corpus[below(corpus.length)]];
    for (let change = below(4); change >= 0; change--) {
      const at = 8 + below(bytes.length - 8);
      const kind = below(3);
      if (kind === 0) bytes[at] = below(256);
      else if (kind === 1) bytes.splice(at, 1);
      else bytes.splice(at, 0, below(256));
    }
    const program = Buffer.from(bytes);
    try {
      const limited = limitCallDepth(program);
      assert.ok(WebAssembly.validate(limited as BufferSource), `round ${round}: ${program.toString('hex')}`);
      accepted++;
    } catch (error) {
      if (!(error instanceof ProfileError)) throw error;
    }
  }
  assert.ok(accepted > 100, `only ${accepted} mutants reached the limiter`);
});

test('content store: files are found by hash only, and checked on reading', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'spuk-content-'));
  try {
    const store = new DevContentStore(directory);
    const hash = await store.putProgram(add);
    assert.deepEqual(await store.loadProgram(hash), add);
    assert.deepEqual(await store.loadInput(await store.putInput([-1n, 2n ** 62n])), [-1n, 2n ** 62n]);
    await assert.rejects(store.loadProgram('../secret'), /not a content hash/);
    await writeFile(join(directory, hash), trapping);
    await assert.rejects(store.loadProgram(hash), /does not match/);
    await writeFile(join(directory, hash), Buffer.alloc(LIMITS.moduleBytes + 100));
    await assert.rejects(store.loadProgram(hash), /too large/);
    await assert.rejects(store.loadInput(await store.putProgram(Buffer.from('[1.5]'))), /list of integers/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

/** Wasmtime 48 on PATH, or inside any WSL distribution. */
function findWasmtime(): Pick<WasmtimeOptions, 'command' | 'guestPath'> | undefined {
  const attempt = (file: string, args: string[]) => {
    try {
      const env = { ...process.env, WSL_UTF8: '1' }; // otherwise wsl.exe lists names in UTF-16
      return execFileSync(file, args, { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'ignore'], timeout: 60_000 }).trim();
    } catch {
      return undefined;
    }
  };
  if (attempt('wasmtime', ['--version'])?.startsWith('wasmtime 48.')) return { command: ['wasmtime'] };
  if (process.platform !== 'win32') return undefined;
  for (const name of attempt('wsl.exe', ['--list', '--quiet'])?.split(/\r?\n/).filter(Boolean) ?? []) {
    const wsl = ['-d', name];
    const path = attempt('wsl.exe', [...wsl, '--', 'bash', '-lc', 'command -v wasmtime']);
    if (path?.startsWith('/') && attempt('wsl.exe', [...wsl, '--exec', path, '--version'])?.startsWith('wasmtime 48.')) {
      return { command: ['wsl.exe', ...wsl, '--exec', path], guestPath: wslPath };
    }
  }
  return undefined;
}

const wasmtime = findWasmtime();
const skip = wasmtime ? false : 'Wasmtime 48 not found';

function executor(programs: Buffer[], inputs: Record<string, bigint[]>, fuel = 1_000_000) {
  const byHash = new Map(programs.map((p) => [programHashOf(p), p]));
  return new WasmtimeExecutor({
    ...wasmtime!,
    fuel,
    loadProgram: async (hash) => byHash.get(hash) ?? Buffer.alloc(0),
    loadInput: async (ref) => inputs[ref],
  });
}

test('Wasmtime: results, traps, fuel and depth become canonical bytes', { skip }, async () => {
  const run = async (program: Buffer, input: bigint[]) =>
    (await executor([program], { in: input }).execute({ programHash: programHashOf(program), encryptedInputRef: 'in' })).toString();
  assert.equal(await run(add, [-7n, 3n]), 'ok:-4');
  assert.equal(await run(trapping, []), 'trap');
  assert.equal(await run(forever, []), 'out-of-fuel');
  assert.equal(await run(recurse, [BigInt(LIMITS.callDepth - 1)]), `ok:${LIMITS.callDepth - 1}`);
  assert.equal(await run(recurse, [BigInt(LIMITS.callDepth)]), 'trap');
});

test('a task that cannot be run gives one agreed result, without starting a runtime', async () => {
  const run = async (program: Buffer, input: bigint[]) => (await new WasmtimeExecutor({
    command: ['spuk-no-such-runtime'], fuel: 1, loadProgram: async () => program, loadInput: async () => input,
  }).execute({ programHash: programHashOf(program), encryptedInputRef: 'in' })).toString();
  assert.equal(await run(add, [1n]), 'invalid-task'); // too few inputs
  assert.equal(await run(add, [1n, 2n ** 40n]), 'invalid-task'); // does not fit the type
  assert.equal(await run(build({ params: [0x7d], results: [], code: [] }), []), 'invalid-task'); // outside the profile
  assert.equal(await run(Buffer.from('not wasm'), []), 'invalid-task');
});

test('a reference that is not a hash, or content over the limit, is the fault of the task', async () => {
  const root = await mkdtemp(join(tmpdir(), 'spuk-invalid-'));
  try {
    const content = new DevContentStore(root);
    const run = new WasmtimeExecutor({
      command: ['spuk-no-such-runtime'], fuel: 1, loadProgram: content.loadProgram, loadInput: content.loadInput,
    });
    const programHash = await content.putProgram(add);
    const oversized = 'a'.repeat(64);
    await writeFile(join(root, oversized), Buffer.alloc(2000));
    for (const task of [
      { programHash: '../outside', encryptedInputRef: oversized },
      { programHash, encryptedInputRef: 'not-a-hash' },
      { programHash, encryptedInputRef: oversized },
    ]) assert.equal((await run.execute(task)).toString(), 'invalid-task');
    // A file that is not there, or was altered, may still be good elsewhere.
    const missing = 'b'.repeat(64);
    const altered = 'c'.repeat(64);
    await writeFile(join(root, altered), '["1","2"]');
    for (const encryptedInputRef of [missing, altered]) {
      assert.equal((await run.execute({ programHash, encryptedInputRef })).toString(), 'data-unavailable');
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Wasmtime: a program that does not match or a missing runtime produce no result', { skip }, async () => {
  const task = { programHash: programHashOf(add), encryptedInputRef: 'in' };
  await assert.rejects(executor([], { in: [1n, 2n] }).execute(task), /does not match its hash/);
  const broken = new WasmtimeExecutor({
    command: ['spuk-no-such-runtime'], fuel: 1, loadProgram: async () => add, loadInput: async () => [1n, 2n],
  });
  await assert.rejects(broken.execute(task), /without a result/);
});

test('Wasmtime: a real program is admitted and its canary answer matches an honest run', { skip }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'spuk-canary-'));
  try {
    const content = new DevContentStore(root);
    const programHash = await content.putProgram(add);
    const run = new WasmtimeExecutor({ ...wasmtime!, fuel: 100_000, loadProgram: content.loadProgram, loadInput: content.loadInput });
    const state = canaryState();
    const generator = new DevCanaries({ state, executor: run, content, perMille: 1000, random: () => 0 });
    await generator.admit(programHash);
    state.post({ programHash, encryptedInputRef: await content.putInput([1n, 2n]), amount: 1n });
    await generator.tick();
    const canary = state.engine.tasks()[1];
    const answer = await run.execute(canary);
    const salt = Buffer.alloc(32, 5);
    for (const v of ['v1', 'v2', 'v3']) state.commit(canary.id, v, devCommitments.validator(answer, salt, v));
    for (const v of ['v1', 'v2', 'v3']) state.reveal(canary.id, v, answer, salt);
    state.advance(6);
    await generator.tick();
    assert.equal(state.engine.get(canary.id).canaryOpened, true);
    assert.deepEqual(state.engine.get(canary.id).slashes, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Wasmtime: three workers execute a real program and the task is accepted', { skip }, async () => {
  const ids = Array.from({ length: 35 }, (_, i) => `v${i + 1}`);
  const keys = new Map(ids.map((id) => [id, generateKeyPairSync('ed25519')]));
  const state = new DevState({
    scheme: devCommitments, selector: { select: (_id, e, n) => e.slice(0, n) },
    windows: { commitWindowBlocks: 5, revealWindowBlocks: 5, challengeWindowBlocks: 5 }, validators: ids,
  });
  const server = createApi(state, new Map([...keys].map(([id, p]) => [id, p.publicKey])));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const client = new SpukClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    const run = executor([add], { 'input-1': [40n, 2n] });
    const records = () => {
      const map = new Map<string, StoredOpening>();
      return {
        load: async (id: string) => map.get(id),
        save: async (id: string, opening: StoredOpening) => { map.set(id, opening); },
        remove: async (id: string) => { map.delete(id); },
      } satisfies OpeningStore;
    };
    const workers = ['v1', 'v2', 'v3'].map(
      (id) => new ValidatorWorker(new ValidatorAgent(client, id, keys.get(id)!.privateKey, devCommitments), run, records()),
    );
    const id = await client.postTask({ programHash: programHashOf(add), encryptedInputRef: 'input-1', amount: 5n });
    for (let step = 0; step < 2; step++) for (const worker of workers) assert.deepEqual((await worker.step()).failed, []);
    await client.request('/dev/advance', { blocks: 6 });
    assert.equal((await client.getTask(id)).status, 'accepted');
  } finally {
    server.close();
  }
});

test('Wasmtime: three validator processes run a stored program and the task is accepted', { skip }, async () => {
  const keys = new Map(Array.from({ length: 35 }, (_, i) => `v${i + 1}`).map((id) => [id, generateKeyPairSync('ed25519')]));
  const state = new DevState({
    scheme: devCommitments, selector: { select: (_id, e, n) => e.slice(0, n) },
    windows: { commitWindowBlocks: 5, revealWindowBlocks: 5, challengeWindowBlocks: 5 }, validators: [...keys.keys()],
  });
  const server = createApi(state, new Map([...keys].map(([id, p]) => [id, p.publicKey])));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const root = await mkdtemp(join(tmpdir(), 'spuk-process-'));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const content = new DevContentStore(join(root, 'content'));
    const client = new SpukClient(url);
    const id = await client.postTask({
      programHash: await content.putProgram(add), encryptedInputRef: await content.putInput([40n, 2n]), amount: 1n,
    });
    const main = fileURLToPath(new URL('../src/validator-main.ts', import.meta.url));
    const passphrase = 'test-only passphrase';
    const [command, , distribution, , path] = wasmtime!.command;
    const step = async (validator: string) => {
      const keyFile = join(root, `${validator}.pem`);
      await writeFile(keyFile, keys.get(validator)!.privateKey.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase }));
      const env = {
        ...process.env, SPUK_DEV_PROVIDERS: '1', SPUK_API: url, SPUK_VALIDATOR_ID: validator, SPUK_KEY_FILE: keyFile,
        SPUK_KEY_PASSPHRASE: passphrase, SPUK_OPENING_KEY: '07'.repeat(32),
        SPUK_OPENING_DIR: join(root, validator), SPUK_CONTENT_DIR: join(root, 'content'), SPUK_FUEL: '100000',
        SPUK_WASMTIME: path ?? command, SPUK_WASMTIME_WSL: distribution ?? '',
      };
      const report = JSON.parse((await promisify(execFile)(process.execPath, [main, '--once'], { env })).stdout) as StepReport;
      assert.deepEqual(report.failed, []);
    };
    for (const validator of ['v1', 'v2', 'v3', 'v1', 'v2', 'v3']) await step(validator);
    await client.request('/dev/advance', { blocks: 6 });
    assert.equal((await client.getTask(id)).status, 'accepted');
  } finally {
    server.close();
    await rm(root, { recursive: true, force: true });
  }
});
