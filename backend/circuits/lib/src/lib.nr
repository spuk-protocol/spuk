// Note hashes for the development harness. Must match backend/src/note.ts.
// PROVISIONAL and not reviewed. The first byte separates the uses of the hash.

pub fn pair(tag: u8, a: [u8; 32], b: [u8; 32]) -> [u8; 32] {
    let mut m: [u8; 65] = [0; 65];
    m[0] = tag;
    for i in 0..32 {
        m[1 + i] = a[i];
        m[33 + i] = b[i];
    }
    std::hash::blake2s(m)
}

pub fn owner_of(secret: [u8; 32]) -> [u8; 32] {
    let mut m: [u8; 33] = [0; 33];
    m[0] = 1;
    for i in 0..32 {
        m[1 + i] = secret[i];
    }
    std::hash::blake2s(m)
}

pub fn note_of(value: u64, owner: [u8; 32], rho: [u8; 32]) -> [u8; 32] {
    let amount: [u8; 8] = (value as Field).to_be_bytes();
    let mut m: [u8; 73] = [0; 73];
    m[0] = 2;
    for i in 0..8 {
        m[1 + i] = amount[i];
    }
    for i in 0..32 {
        m[9 + i] = owner[i];
        m[41 + i] = rho[i];
    }
    std::hash::blake2s(m)
}
