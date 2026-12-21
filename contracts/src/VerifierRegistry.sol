// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.39;

/// v1: an allowlist run by the team. Stores only the hash of each verifier's ML-KEM key.
/// Not audited. The owner can change the list at any time and is therefore trusted.
contract VerifierRegistry {
    struct Verifier {
        bytes32 keyHash;
        string endpoint;
    }

    address public immutable owner; // a multisig in deployment
    address[] public verifiers; // every verifier ever added
    mapping(address => Verifier) public info; // kept after removal, for tasks picked before it
    mapping(address => uint256) public addedAt;
    mapping(address => uint256) public removedAt; // zero while listed

    event Added(address indexed verifier, bytes32 keyHash, string endpoint);
    event Removed(address indexed verifier);

    error NotAllowed();
    error NotEnough();

    constructor(address owner_) {
        owner = owner_;
    }

    function add(address verifier, bytes32 keyHash, string calldata endpoint) external {
        if (msg.sender != owner || keyHash == 0 || info[verifier].keyHash != 0) revert NotAllowed();
        info[verifier] = Verifier(keyHash, endpoint);
        addedAt[verifier] = block.timestamp;
        verifiers.push(verifier);
        emit Added(verifier, keyHash, endpoint);
    }

    /// A removed address cannot be added again.
    function remove(address verifier) external {
        if (msg.sender != owner || info[verifier].keyHash == 0 || removedAt[verifier] != 0) revert NotAllowed();
        removedAt[verifier] = block.timestamp;
        emit Removed(verifier);
    }

    /// Two different verifiers chosen by `seed` from the list as it was at time `asOf`, never
    /// `buyer` or `seller`. A change made after `asOf` has no effect on the choice.
    /// shortcut: reads the whole history, fine for a team run set; an open set needs sampling.
    function pick(bytes32 seed, address buyer, address seller, uint256 asOf)
        external
        view
        returns (address a, address b)
    {
        address[] memory list = verifiers;
        uint256 n;
        for (uint256 i = 0; i < list.length; i++) {
            address v = list[i];
            bool listed = addedAt[v] <= asOf && (removedAt[v] == 0 || removedAt[v] > asOf);
            if (listed && v != buyer && v != seller) list[n++] = v;
        }
        if (n < 2) revert NotEnough();
        uint256 first = uint256(seed) % n;
        uint256 second = uint256(keccak256(abi.encode(seed))) % (n - 1);
        if (second >= first) second++;
        return (list[first], list[second]);
    }
}
