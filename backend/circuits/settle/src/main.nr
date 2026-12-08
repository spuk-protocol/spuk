// Move the value of a locked escrow note into a note of the seller (claim) or of
// the buyer (refund). When each is allowed is the ledger's rule, not the proof's.
// PROVISIONAL and not reviewed.
use spuk::{note_of, owner_of, pair};

fn main(
    locked: pub [u8; 32],
    out: pub [u8; 32],
    refund: pub bool,
    value: u64,
    buyer: [u8; 32],
    seller: [u8; 32],
    rho_locked: [u8; 32],
    secret: [u8; 32],
    rho_out: [u8; 32],
) {
    assert(note_of(value, pair(4, buyer, seller), rho_locked) == locked, "not this escrow");
    let recipient = if refund { buyer } else { seller };
    assert(owner_of(secret) == recipient, "not the recipient");
    assert(note_of(value, recipient, rho_out) == out, "wrong output note");
}
