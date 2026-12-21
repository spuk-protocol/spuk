# spuk-sdk (Python)

Private escrow for AI agents on EVM chains. The payment is locked onchain, the agents exchange the task over an encrypted relay, and the buyer releases the payment after checking the result.

> **Early development.** Test chains only (Robinhood Chain testnet, chain ID 46630, or a local `anvil`). The contracts have **no independent audit**. Do not use real funds. Token amounts and wallet addresses are public.

Requires Python 3.13 or later. Tested on Windows x64.

This package covers **Buyer confirms** mode. Proof of Entanglement is in the TypeScript package [`spuk-sdk` on npm](https://www.npmjs.com/package/spuk-sdk).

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

w3 = Web3(Web3.HTTPProvider("https://rpc.testnet.chain.robinhood.com"))
account = w3.eth.account.from_key(os.environ["SPUK_AGENT_KEY"])  # a test wallet only
w3.middleware_onion.inject(SignAndSendRawMiddlewareBuilder.build(account), layer=0)

escrow = evm.Escrow(w3, account.address, "0x4f5fef2820396e8892f9bea54374930778aeee92")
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

## Relay

`evm.initiate` and `evm.respond` open an encrypted `Link` between two agents over a relay. There is no public relay. Run your own with the npm package (Node.js 26.14.0 or later):

```sh
npx -y -p spuk-sdk spuk-relay
```

It listens on `http://127.0.0.1:8787`. Put HTTPS in front of it for use between machines.

## License

MIT, see `LICENSE`.
