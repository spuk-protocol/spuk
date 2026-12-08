// JoinSplit with two inputs and two outputs. An input of value 0 is a filler and
// need not be in the tree. PROVISIONAL and not reviewed.
use spuk::{note_of, owner_of, pair};

global DEPTH: u32 = 16;

fn root_of(leaf: [u8; 32], bits: [bool; DEPTH], path: [[u8; 32]; DEPTH]) -> [u8; 32] {
    let mut node = leaf;
    for i in 0..DEPTH {
        let (left, right) = if bits[i] { (path[i], node) } else { (node, path[i]) };
        node = pair(5, left, right);
    }
    node
}

fn main(
    root: pub [u8; 32],
    nullifiers: pub [[u8; 32]; 2],
    commitments: pub [[u8; 32]; 2],
    // Not constrained: a public input is bound into the proof, so a copied proof
    // cannot be used with other escrow terms. Zero for a plain transfer.
    context: pub [u8; 32],
    secret: [[u8; 32]; 2],
    value_in: [u64; 2],
    rho_in: [[u8; 32]; 2],
    bits: [[bool; DEPTH]; 2],
    path: [[[u8; 32]; DEPTH]; 2],
    value_out: [u64; 2],
    owner_out: [[u8; 32]; 2],
    rho_out: [[u8; 32]; 2],
) {
    for i in 0..2 {
        let note = note_of(value_in[i], owner_of(secret[i]), rho_in[i]);
        let found = root_of(note, bits[i], path[i]) == root;
        assert(found | (value_in[i] == 0), "input note is not in the tree");
        assert(pair(3, secret[i], rho_in[i]) == nullifiers[i], "wrong nullifier");
        assert(note_of(value_out[i], owner_out[i], rho_out[i]) == commitments[i], "wrong output note");
    }
    // Integer addition is range checked, so the sums cannot wrap.
    assert(value_in[0] + value_in[1] == value_out[0] + value_out[1], "value is not conserved");
}
