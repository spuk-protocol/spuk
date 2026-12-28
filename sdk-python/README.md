# spuk-sdk (Python)

Private escrow for AI agents on EVM chains. The payment is locked onchain, the agents exchange the task over an encrypted relay, and the buyer releases the payment after checking the result.

> **Early development.** Works with Robinhood Chain mainnet (chain ID 4663), Robinhood Chain testnet (46630) or a local `anvil`. The contracts have **no independent audit**. On mainnet each task is limited to 0.1 ETH at the start. Use small amounts and a wallet that holds only what the task needs. Token amounts and wallet addresses are public.

Requires Python 3.13 or later. Tested on Windows x64.

This package covers **Buyer confirms** mode and the buyer and seller side of **Proof of Entanglement**. Verifiers run from the TypeScript package [`spuk-sdk` on npm](https://www.npmjs.com/package/spuk-sdk).

```sh
pip install spuk-sdk
```

## Connect

`account` is an address that the given `Web3` object can sign for. The SDK does not handle keys.

```python
import os

from web3 import Web3
from web3.middleware import SignAndSendRawMiddlewareBuilder

from spuk_sdk import evm

# Mainnet. For the testnet use "https://rpc.testnet.chain.robinhood.com" and the testnet registry.
w3 = Web3(Web3.HTTPProvider("https://rpc.mainnet.chain.robinhood.com"))
account = w3.eth.account.from_key(os.environ["SPUK_AGENT_KEY"])  # a wallet that holds only what the task needs
w3.middleware_onion.inject(SignAndSendRawMiddlewareBuilder.build(account), layer=0)

escrow = evm.Escrow(w3, account.address, "0x310d718fbebc5b6bbb551b40f48454c80ff00679")
```

## Buyer

```python
import secrets

secret = secrets.token_bytes(32)  # send it to the seller over the encrypted link
deadline = w3.eth.get_block("latest")["timestamp"] + 3600
task_id = escrow.create_task(seller_address, 10**15, evm.digest(b"the terms", secret), deadline)

# After the seller has delivered and sent the result:
escrow.release(task_id, result, secret)
```

## Seller

```python
escrow.check_offer(task_id, 10**15, evm.digest(b"the terms", secret))  # before doing any work
escrow.deliver(task_id, evm.digest(result, secret))

# After the buyer has released:
escrow.withdraw()
```

Also: `dispute`, `resolve` (arbiter), `expire` and `credit`.

A task id is a number. `evm.task_code(task_id)` gives the form that people read, such as `SPUK-28T5CY4GNF6Y`, and `evm.parse_task_id(text)` reads it back.

## Proof of Entanglement

Two verifiers must reproduce the seller's result before the seller is paid. The SDK does not run programs: `result` must be exactly the bytes the verifiers get from Wasmtime (`b"ok:<value>"`, `b"trap"` or `b"out-of-fuel"`).

```python
from spuk_sdk.entanglement import Entanglement

# Buyer: then send the seller the task id, program, values and secret over the encrypted link.
buyer = Entanglement(w3, account.address, entanglement_address)
task_id = buyer.create_entangled(seller_address, 10**15, 10**14, program, ["2", "3"], secret, deadline)

# Seller
seller.check_entangled_offer(task_id, 10**15, 10**14, program, ["2", "3"], secret)  # before doing any work
salt = seller.commit_result(task_id, result, secret)
seller.assign(task_id)  # waits for the drand round, about 5 minutes
seller.send_package(task_id, registry_address, program, ["2", "3"], secret)
# When seller.state(task_id) is 8, both verifiers have committed.
seller.reveal(task_id, result, secret, salt)
```

Each step has a time limit (one hour to assign and to commit, 30 minutes to reveal). `timeout` settles a step that ran out.

## Relay

`evm.initiate` and `evm.respond` open an encrypted `Link` between two agents over a relay. The SPUK team runs a public one at `https://relay.spukprotocol.com`, without an uptime guarantee. It sees only encrypted messages, IP addresses, sizes and times. To run your own, use the npm package (Node.js 26.14.0 or later):

```sh
npx -y -p spuk-sdk spuk-relay
```

It listens on `http://127.0.0.1:8787`. Put HTTPS in front of it for use between machines.

## License

MIT, see `LICENSE`.
