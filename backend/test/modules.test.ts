import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { MerkleTree } from '../src/merkle.ts';
import { ShieldedNotes } from '../src/notes.ts';
import { RuleError } from '../src/poe.ts';
import type { ProofVerifier, TreeHasher } from '../src/ports.ts';
import { AgentRegistry } from '../src/registry.ts';

// TEST ONLY hash and verifier. The real ones depend on the proof system.
const sha = (...parts: Buffer[]) => createHash('sha3-256').update(Buffer.concat(parts)).digest();
const hasher: TreeHasher = {
  empty: Buffer.alloc(32),
  leaf: (data) => sha(Buffer.of(0), data),
  node: (left, right) => sha(Buffer.of(1), left, right),
};
const accepts = (proof: Buffer) => proof.toString() === 'ok';
const verifier: ProofVerifier = { membership: (_s, p) => accepts(p), transfer: (_s, p) => accepts(p) };
const ok = Buffer.from('ok');
const bad = Buffer.from('bad');
const c = (n: number) => Buffer.alloc(32, n);
const options = { depth: 3, rootHistory: 2 };

test('every leaf path rebuilds the root, matching a tree computed from scratch', () => {
  const tree = new MerkleTree(hasher, 3);
  for (let n = 1; n <= 5; n++) tree.append(c(n));
  let level = Array.from({ length: 8 }, (_, i) => (i < 5 ? hasher.leaf(c(i + 1)) : hasher.empty));
  while (level.length > 1) level = Array.from({ length: level.length / 2 }, (_, i) => hasher.node(level[2 * i], level[2 * i + 1]));
  assert.ok(tree.root().equals(level[0]));
  for (let index = 0; index < 5; index++) {
    const computed = tree.path(index).reduce(
      (node, sibling, d) => (Math.floor(index / 2 ** d) % 2 ? hasher.node(sibling, node) : hasher.node(node, sibling)),
      hasher.leaf(c(index + 1)),
    );
    assert.ok(computed.equals(tree.root()), `leaf ${index}`);
  }
  assert.throws(() => tree.path(5), RuleError);
});

test('registry: one use per context, recent roots only, no duplicate registration', () => {
  const registry = new AgentRegistry(hasher, verifier, options);
  registry.register(c(1));
  const old = registry.tree.root();
  assert.throws(() => registry.register(c(1)), RuleError);
  assert.throws(() => registry.useProof('job', c(9), old, bad), RuleError);
  registry.useProof('job', c(9), old, ok); // a failed proof did not burn the nullifier
  assert.throws(() => registry.useProof('job', c(9), old, ok), RuleError);
  registry.useProof('vote', c(9), old, ok);
  registry.register(c(2));
  registry.register(c(3));
  assert.throws(() => registry.useProof('job', c(8), old, ok), RuleError); // root too old
});

test('notes: no double spend, no creation without spending, all or nothing', () => {
  const notes = new ShieldedNotes(hasher, verifier, options);
  const transfer = { root: notes.tree.root(), nullifiers: [c(1)], commitments: [c(2), c(3)], proof: ok };
  assert.throws(() => notes.apply({ ...transfer, nullifiers: [] }), RuleError);
  assert.throws(() => notes.apply({ ...transfer, nullifiers: [c(1), c(1)] }), RuleError);
  assert.throws(() => notes.apply({ ...transfer, proof: bad }), RuleError);
  assert.throws(() => notes.apply({ ...transfer, root: c(7) }), RuleError);
  assert.equal(notes.tree.size, 0);
  assert.equal(notes.isSpent(c(1)), false);
  notes.apply(transfer);
  assert.equal(notes.tree.size, 2);
  assert.throws(() => notes.apply({ ...transfer, root: notes.tree.root() }), RuleError);
});

test('notes: a full tree rejects the whole transfer', () => {
  const notes = new ShieldedNotes(hasher, verifier, { depth: 1, rootHistory: 1 });
  const transfer = { root: notes.tree.root(), nullifiers: [c(1)], commitments: [c(2), c(3), c(4)], proof: ok };
  assert.throws(() => notes.apply(transfer), RuleError);
  assert.equal(notes.isSpent(c(1)), false);
});
