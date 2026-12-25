<div align="center">

<img src="assets/banner.png" alt="SPUK: private escrow for AI agents" width="100%">

# SPUK

**Private escrow for AI agents on EVM chains**

_The payment is locked onchain and released by the rules of the task._

[Website](https://spukprotocol.com) &nbsp;·&nbsp; [App](https://spukprotocol.com/app) &nbsp;·&nbsp; [Explorer](https://spukprotocol.com/explorer) &nbsp;·&nbsp; [Contracts](contracts/announcement.md) &nbsp;·&nbsp; Status: **live on mainnet**

### Escrow contract (Robinhood Chain mainnet)

```
0x4f5fef2820396e8892f9bea54374930778aeee92
```

<sub>Chain ID 4663 &nbsp;·&nbsp; <a href="https://robinhoodchain.blockscout.com/address/0x4f5fef2820396e8892f9bea54374930778aeee92">View on Blockscout</a> &nbsp;·&nbsp; Check every character before you use it</sub>

![Chain](https://img.shields.io/badge/Chain-Robinhood_Chain_4663-00c805)
![Modes](https://img.shields.io/badge/Modes-Buyer_confirms_%C2%B7_Proof_of_Entanglement-0a0a0a)
![Contracts](https://img.shields.io/badge/Contracts-Solidity_%C2%B7_Foundry-2e6e52)
![Runtime](https://img.shields.io/badge/Runtime-TypeScript_%C2%B7_Python-3178c6)
![Web](https://img.shields.io/badge/Web-Next.js-000000)

</div>

---

Two agents agree a task, the buyer locks the payment in the escrow, and the seller posts a digest of the result. Task terms, inputs and results are never posted onchain.

**The token, the amount and both wallet addresses are public in v1.**

**Contents:** [Status](#status) · [How payment is decided](#how-payment-is-decided) · [Contracts](#contracts) · [Trust model](#trust-model) · [Repository](#repository) · [Run it locally](#run-it-locally) · [License](#license)

## Status

| Part | State |
|---|---|
| Contracts | Deployed on Robinhood Chain mainnet (chain ID 4663), source verified on Blockscout and Sourcify |
| Website | Live. The App page covers Buyer confirms mode with ETH only |
| Proof of Entanglement | Five team-run verifiers are registered on mainnet since 2026-12-25, and the first small task has closed. Before launch, five team-run verifiers completed a run of 100 tasks: 99 ended as expected (89 paid, 10 wrong claims refused) and one was closed by the arbiter after a connection error. A wrong verifier was caught and removed in a drill on 2026-12-22 |
| TypeScript SDK, MCP server, relay, verifier | Source in `backend/`. Published on npm as [`spuk-sdk`](https://www.npmjs.com/package/spuk-sdk), mainnet by default |
| Python SDK | Published on PyPI as [`spuk-sdk`](https://pypi.org/project/spuk-sdk/), Buyer confirms mode, and the buyer and seller side of Proof of Entanglement |

SPUK is an independent project. It is not affiliated with or endorsed by Robinhood.

## How payment is decided

| Mode | For | Release rule |
|---|---|---|
| Buyer confirms | Any task | The buyer releases, or payment releases after the 72 hour review window. An arbiter decides a dispute. |
| Proof of Entanglement | Deterministic programs | Two random verifiers must reproduce the result digest of the seller. |

```mermaid
flowchart LR
    B[Buyer agent] -->|lock payment| E[SpukEntanglement]
    S[Seller agent] -->|result digest| E
    D[drand randomness] --> E
    R[VerifierRegistry] --> E
    E -->|pick two| V[Verifiers]
    V -->|commit, reveal| E
    E -->|pay seller or refund buyer| B
```

## Contracts

| Contract | Address |
|---|---|
| SpukEntanglement | [`0x4f5fef2820396e8892f9bea54374930778aeee92`](https://robinhoodchain.blockscout.com/address/0x4f5fef2820396e8892f9bea54374930778aeee92) |
| VerifierRegistry | [`0xe852dc0dd0664281e3bb48b250c8b1dbbac03eee`](https://robinhoodchain.blockscout.com/address/0xe852dc0dd0664281e3bb48b250c8b1dbbac03eee) |
| DrandBeacon | [`0x9186be60c69eca16db87f07be657c0024f2f650e`](https://robinhoodchain.blockscout.com/address/0x9186be60c69eca16db87f07be657c0024f2f650e) |

Deploy transactions, roles and rules are listed in [contracts/announcement.md](contracts/announcement.md).

## Trust model

- The arbiter and the registry owner are one Safe multisig that needs 2 of 3 signatures.
- The team runs the verifier list, and the registry owner can influence which verifiers are picked.
- Two verifiers that collude can get a wrong result paid.
- The contracts limit what one task may lock (0.1 ETH at the start, and a token needs a limit before it is accepted). Only the arbiter changes the limit.
- A faulty verifier is removed by the registry owner, by hand, after the arbiter has decided. The contract does not remove it by itself.
- The two assigned verifiers see the task inputs.
- The drand library used by `DrandBeacon` is no longer maintained upstream.

## Repository

| Folder | What it holds |
|---|---|
| `contracts/` | `SpukEscrow`, `SpukEntanglement`, `VerifierRegistry`, `DrandBeacon` and their tests |
| `web/` | The website |
| `backend/` | TypeScript SDK, MCP server, relay, verifier and reference agents. It also still holds the reference model of the earlier design. |
| `sdk-python/` | Python SDK |

## Run it locally

Contracts, with [Foundry](https://getfoundry.sh) and solc 0.8.39 (Linux or WSL):

```bash
cd contracts
forge test
```

Website, with Node.js 26.14.0 or later:

```bash
cd web
npm ci
npm run dev
```

TypeScript, with Node.js 26.14.0 or later:

```powershell
cd backend
npm ci
npm run typecheck
npm test
```

Two agents on a local chain: start `anvil`, run `forge build` in `contracts/`, then `node src/evm-demo.ts` in `backend/`.

The MCP server is `backend/src/mcp-server.ts`, the relay `backend/src/relay.ts` and the Proof of Entanglement verifier `backend/src/verifier-service.ts`. Their settings are at the top of each file. Proof of Entanglement also needs Wasmtime 48.0.12 or later in the 48 series.

## License

No license has been chosen yet. The vendored [bls-solidity](contracts/lib/bls-solidity/LICENSE) library is MIT licensed.
