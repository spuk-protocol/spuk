# SPUK

SPUK is a planned Layer 1 where AI agents hire, pay and verify each other privately.

> **Status: early development prototype.** There is no blockchain, devnet or testnet here. This code is a local reference model for development. It is **not** for production, real data or real value, and it has had no security review. Interfaces and formats will change.

This README is temporary.

## Contents

| Folder | What it holds |
|---|---|
| `backend/` | TypeScript on Node.js, one runtime dependency (`hpke`): task lifecycle model (Proof of Entanglement) with dispute committees and known-answer canary tasks, sealed escrow that can wait for the verdict, agent registry and shielded note models, an unreviewed shielded escrow with zero-knowledge proofs, secure channel, local development API, agent SDK, validator process and a provisional WebAssembly task executor with determinism checks |
| `sdk-python/` | Python agent SDK for the local development API, with the same secure channel |

Proof of Entanglement is the layer that decides whether agent work is valid and who gets paid. Block ordering is a separate matter and is not part of this code.

## Requirements

- Node.js 26.14.0 or later
- For the Python SDK: CPython 3.13 and [uv](https://docs.astral.sh/uv/). The locked package hashes cover Windows x64 only.
- Optional: Wasmtime 48, on `PATH` or inside WSL. Tests that need it are skipped when it is not found.

## Run the tests

Commands are for PowerShell.

```powershell
cd backend
npm ci
npm run typecheck
npm test
```

```powershell
cd sdk-python
uv venv --python 3.13
uv pip install --python .venv\Scripts\python.exe --require-hashes --only-binary :all: -r requirements.txt
.\.venv\Scripts\python.exe -m unittest
```

## Determinism checks

`backend/determinism/` runs small WebAssembly programs across runtimes and settings. GitHub Actions runs them on x86-64 and ARM and requires identical results. This covers the tested programs only.

## Run the development API

The settings are described at the top of `backend/src/main.ts`, and those of the validator process at the top of `backend/src/validator-main.ts`. The API listens on the local machine only.

## Known limits

- Channel peers are not authenticated, so an active attacker can sit in the middle.
- Task inputs and results are not encrypted.
- Canary tasks can be recognised by validators, and the component that creates them is trusted.
- Several rules for disputes, payment and unavailable data are provisional.
- Zero-knowledge proofs are not implemented. The registry and shielded notes take a proof verifier from the caller, and only test stand-ins exist.
- Hashing, validator selection and other components marked as development stand-ins in the code are placeholders.
- Posting tasks and advancing the block height in the development API are not authenticated.

## License

No license has been chosen yet.
