#!/usr/bin/env bash
# End to end run on a local anvil chain: create, deliver, release, withdraw. Run in WSL.
# Uses anvil's unlocked local accounts, so no private key appears anywhere.
set -euo pipefail
cd "$(dirname "$0")"
bin="$HOME/.foundry/bin"
export ETH_RPC_URL="http://127.0.0.1:8545"

"$bin/anvil" --silent --hardfork prague &
anvil_pid=$!
trap 'kill "$anvil_pid"' EXIT
until "$bin/cast" chain-id >/dev/null 2>&1; do sleep 0.2; done

read -r buyer seller arbiter < <("$bin/cast" rpc eth_accounts | tr -d '[]"' | awk -F, '{print $1, $2, $3}')
send() { "$bin/cast" send --unlocked "$@" >/dev/null; }

escrow=$("$bin/forge" create src/SpukEscrow.sol:SpukEscrow --broadcast --unlocked --from "$arbiter" \
    --constructor-args "$arbiter" 500 | awk '/Deployed to:/ {print $3}')
echo "escrow    $escrow"

deadline=$(($("$bin/cast" block latest --field timestamp) + 86400))
send --from "$buyer" --value 1ether "$escrow" "createTask(address,address,uint256,bytes32,uint64)" \
    "$seller" 0x0000000000000000000000000000000000000000 1ether "$("$bin/cast" keccak 'demo terms')" "$deadline"
echo "created   task 1, 1 ETH locked"
send --from "$seller" "$escrow" "deliver(uint256,bytes32)" 1 "$("$bin/cast" keccak 'demo result')"
echo "delivered"
send --from "$buyer" "$escrow" "release(uint256)" 1
echo "released"

before=$("$bin/cast" balance "$seller")
send --from "$seller" "$escrow" "withdraw(address)" 0x0000000000000000000000000000000000000000
after=$("$bin/cast" balance "$seller")
echo "withdrawn seller balance $("$bin/cast" from-wei "$before") -> $("$bin/cast" from-wei "$after") ETH"
left=$("$bin/cast" balance "$escrow")
[ "$left" = 0 ] || { echo "FAIL: escrow still holds $left wei"; exit 1; }
echo "OK"
