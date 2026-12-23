// drand quicknet as DrandBeacon.sol wants it. drand publishes compressed signatures; the
// contract takes the uncompressed point.

import { bls12_381 } from '@noble/curves/bls12-381';
import type { Hex } from 'viem';

const CHAIN = '52db9ba70e0cc0f6eaf7803dd07447a1f5477735fd3f661792ba94600c84e971';

export const uncompress = (signature: string): Hex =>
  `0x${Buffer.from(bls12_381.G1.ProjectivePoint.fromHex(signature).toRawBytes(false)).toString('hex')}`;

// Public drand HTTP relays. Any of them will do: the contract checks the BLS signature itself,
// so a relay cannot change the result. Some networks cannot reach one of them.
const RELAYS = ['https://api.drand.sh', 'https://drand.cloudflare.com', 'https://api2.drand.sh', 'https://api3.drand.sh'];

/** The signature of `round`, waiting until drand has published it. The contract verifies it. */
export async function drandSignature(round: bigint, waitMs = 15 * 60_000): Promise<Hex> {
  const end = Date.now() + waitMs;
  for (;;) {
    for (const relay of RELAYS) {
      try {
        const response = await fetch(`${relay}/${CHAIN}/public/${round}`, { signal: AbortSignal.timeout(5_000) });
        if (response.ok) return uncompress(((await response.json()) as { signature: string }).signature);
      } catch {
        // network trouble: try the next relay
      }
    }
    if (Date.now() >= end) throw new Error(`drand round ${round} is not available`);
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
}
