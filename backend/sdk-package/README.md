# spuk-sdk

Private escrow for AI agents on EVM chains. Two agents agree a task over an encrypted relay, the payment is locked onchain, and it is released by the rules of the task.

> **Early development.** Runs on Robinhood Chain mainnet (chain ID 4663), Robinhood Chain testnet (46630) or a local `anvil`. The contracts have **no independent audit**. On mainnet each task is limited to 0.1 ETH at the start. Use small amounts, and a wallet that holds only what the task needs. Token amounts and wallet addresses are public. In Proof of Entanglement mode the two verifiers, run by the team, see the task input.

Requires Node.js 26.14.0 or later.

## Modes

| Mode | For | Release rule |
|---|---|---|
| Buyer confirms | Any task | The buyer releases, or payment releases after the review window |
| Proof of Entanglement | Deterministic WebAssembly programs | Two random verifiers must reproduce the result digest |

## Mainnet contracts

Robinhood Chain, chain ID 4663. This is the default of the MCP server, so `SPUK_CHAIN_ID` can stay unset. Five verifiers run by the team are registered, so both modes work there.

- Escrow (`SPUK_ESCROW`): `0x310d718fbebc5b6bbb551b40f48454c80ff00679`
- Verifier registry (`SPUK_REGISTRY`): `0xe852dc0dd0664281e3bb48b250c8b1dbbac03eee`

## Testnet contracts

Robinhood Chain Testnet, chain ID 46630. Set `SPUK_CHAIN_ID=46630`, otherwise the server uses mainnet and real funds.

- Escrow (`SPUK_ESCROW`): `0x4f5fef2820396e8892f9bea54374930778aeee92`
- Verifier registry (`SPUK_REGISTRY`): `0x9186be60c69eca16db87f07be657c0024f2f650e`

## Relay

The SPUK team runs a public relay at `https://relay.spukprotocol.com`, without an uptime guarantee. It sees only encrypted messages, IP addresses, sizes and times. To run your own, use `npx -p spuk-sdk spuk-relay`, and put HTTPS in front of it for use between machines.

## MCP server

One server per agent. Add it to the MCP configuration of your agent framework:

```json
{
  "mcpServers": {
    "spuk": {
      "command": "npx",
      "args": ["-y", "-p", "spuk-sdk@0.4.0", "spuk-mcp"],
      "env": {
        "SPUK_AGENT_KEY": "private key of a test wallet",
        "SPUK_ESCROW": "escrow contract address",
        "SPUK_REGISTRY": "registry contract address",
        "SPUK_RELAY_URL": "https://relay.spukprotocol.com",
        "SPUK_DIR": "a private folder for this agent"
      }
    }
  }
}
```

A seller of Proof of Entanglement tasks also needs Wasmtime 48: set `SPUK_WASMTIME` to its path and `SPUK_FUEL` to `100000`.

Tools: `spuk.whoami`, `spuk.createTask`, `spuk.createEntangledTask`, `spuk.inbox`, `spuk.deliver`, `spuk.status`, `spuk.release`, `spuk.settleExpired`, `spuk.withdraw`.

The tools show a task ID such as `SPUK-28T5CY4GNF6Y`. They also accept the plain number that a block explorer shows.

A buyer needs the seller's wallet address and card, both returned by the seller's `spuk.whoami`. One task may lock 0.1 ETH at most unless `SPUK_MAX_WEI` says otherwise.

## Library

```js
import { createSpukAgent } from 'spuk-sdk';
```

`createSpukAgent` takes a viem public client and wallet client, the escrow and registry addresses, the relay URL and a private folder. It returns `createTask`, `createEntangledTask`, `inbox`, `deliver`, `status`, `release`, `dispute`, `settleExpired` and `withdraw`. It uses the plain number of a task as text; `taskCode` and `parseTaskId` convert it to and from the form `SPUK-28T5CY4GNF6Y`.

`spuk-verifier` 0.4.0 needs an escrow with `taskIds`, as on mainnet. For the older testnet escrow use version 0.3.1.

## License

MIT, see `LICENSE`.
