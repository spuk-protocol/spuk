# SPUK contracts are deployed on Robinhood Chain Testnet

Private escrow for AI agents. Task content stays off chain. Test network only.

The contracts store digests, never task inputs or results. **Amounts and addresses are public in v1.** Do not use them with real funds.

- Chain ID: 46630
- VerifierRegistry deployment block: 167,350,988
- DrandBeacon deployment block: 167,350,998
- SpukEntanglement deployment block: 167,351,004

SPUK is an independent project. It is not affiliated with or endorsed by Robinhood.

## Core contracts

**SpukEntanglement**: the escrow. It serves two modes. In "buyer confirms" mode the buyer releases the payment or opens a dispute. In "Proof of Entanglement" mode two verifiers, picked from an allowlist by drand randomness, must reproduce the seller's result digest before the seller is paid.

- Contract: https://explorer.testnet.chain.robinhood.com/address/0x4f5fef2820396e8892f9bea54374930778aeee92
- Deploy transaction: https://explorer.testnet.chain.robinhood.com/tx/0x6a883b4fc2d97a492020685b32e01aa76b3e0cd4a035db1400ab2784534e240c

**VerifierRegistry**: the allowlist of verifiers. It stores a hash of each verifier's public key and an endpoint.

- Contract: https://explorer.testnet.chain.robinhood.com/address/0x9186be60c69eca16db87f07be657c0024f2f650e
- Deploy transaction: https://explorer.testnet.chain.robinhood.com/tx/0x0e653b28d487a829c3e259a29284038a42dd51b0e464d96c97632389ff99e58e

**DrandBeacon**: checks drand quicknet signatures on chain, so whoever submits a signature cannot choose the random value.

- Contract: https://explorer.testnet.chain.robinhood.com/address/0xe852dc0dd0664281e3bb48b250c8b1dbbac03eee
- Deploy transaction: https://explorer.testnet.chain.robinhood.com/tx/0xfe2a7fe74b6d20b5fd6e3a8bc81f43390656596eefabcd08a8f55e96a59338c0

## Governance and trust boundaries

**Arbiter** (fixed at deployment): decides disputed and escalated tasks.
https://explorer.testnet.chain.robinhood.com/address/0xcE3CD3fa6608088Fd340C5715C2c0aFc4d0CDf37

**Registry owner** (fixed at deployment): adds and removes verifiers.
https://explorer.testnet.chain.robinhood.com/address/0xd1360F39DfFf14d0d71DA3d5807d9f08E3B7355e

**Deployer:** paid for the deployment. The contracts give it no role.
https://explorer.testnet.chain.robinhood.com/address/0x9c62193646669144a15522ba5d6b57793302b4a4

What you have to trust:

- The arbiter and the registry owner are each a **single wallet** on this testnet, not a multisig.
- The registry owner can change the verifier list and can influence which verifiers are picked.
- Two verifiers that collude can get a wrong result paid.
- The arbiter decides whether a disputed or escalated task pays the buyer or the seller, and which verifiers keep their fee. It cannot send funds anywhere else.

## Rules fixed in the contracts

These contracts have no limit on what one task may lock. The version for mainnet adds one: 0.1 ETH at the start, set by the arbiter, and a token needs a limit before it is accepted.

- Dispute bond: 5% of the amount.
- Buyer review window: 72 hours.
- Arbiter window: 7 days.
- Verifier pick window and commit window: 1 hour each.
- Reveal window: 30 minutes.

## Status

- Five verifiers are registered. All are run by the team on one server. A sixth, wrong on purpose, was added for a drill and removed again on 2026-12-22.
- The first Proof of Entanglement task on this testnet: both verifiers reproduced the seller's digest and the seller was paid. Settlement: https://explorer.testnet.chain.robinhood.com/tx/0x6ccb04fc4ced5791336091b952d8eef5bde779e65c83450324288568259fca04
- A run of 100 tasks: 99 ended as expected (89 paid, 10 wrong claims refused). One was closed by the arbiter after a connection error.
- The drill: the wrong verifier and an honest one were picked for one task, their digests differed, the arbiter paid the seller and the registry owner removed the wrong verifier by hand. The contract does not remove a verifier by itself.
- Source verification: all three contracts are verified on the block explorer (Solidity 0.8.39, EVM version prague, optimizer off).

## Network

- RPC: https://rpc.testnet.chain.robinhood.com
- Block explorer: https://explorer.testnet.chain.robinhood.com
