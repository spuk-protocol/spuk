// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.39;

import {SpukEscrow} from "./SpukEscrow.sol";
import {VerifierRegistry} from "./VerifierRegistry.sol";

/// A public randomness beacon (drand). `verify` reverts unless `signature` is the one of `round`,
/// so whoever submits it has no choice about the value.
interface IBeacon {
    function roundAt(uint256 timestamp) external view returns (uint64);
    function verify(uint64 round, bytes calldata signature) external view returns (bytes32);
}

/// SpukEscrow plus "Proof of Entanglement" mode: two random verifiers must reproduce the
/// seller's result digest before the seller is paid. Not audited.
contract SpukEntanglement is SpukEscrow {
    struct Entangled {
        bytes32 programHash;
        bytes32 inputHash; // H(input, taskSecret)
        uint256 fee; // for both verifiers together
        bytes32 sellerCommit; // H(digest, salt, seller, id)
        bytes32 sellerDigest; // zero until revealed
        uint64 round;
        address[2] verifier;
        bytes32[2] commit; // H(digest, salt, verifier, id)
        bytes32[2] digest; // zero until revealed
    }

    uint64 public constant PICK_WINDOW = 1 hours;
    uint64 public constant COMMIT_WINDOW = 1 hours;
    uint64 public constant REVEAL_WINDOW = 30 minutes;
    // Time between the seller's commit and the beacon round used, so it is not yet published even
    // when the sequencer's clock is behind. shortcut: a clock more than this behind defeats it.
    uint64 public constant ROUND_DELAY = 5 minutes;

    VerifierRegistry public immutable registry;
    IBeacon public immutable beacon;
    mapping(uint256 => Entangled) internal entangled;

    event EntangledCreated(uint256 indexed id, bytes32 programHash, bytes32 inputHash, uint256 fee);
    event SellerCommitted(uint256 indexed id, uint64 round);
    event Assigned(uint256 indexed id, address first, address second);
    event VerifierCommitted(uint256 indexed id, address indexed verifier);
    event Revealed(uint256 indexed id, address indexed who, bytes32 digest);
    event Escalated(uint256 indexed id);

    constructor(address arbiter_, uint16 bondBps_, VerifierRegistry registry_, IBeacon beacon_)
        SpukEscrow(arbiter_, bondBps_)
    {
        registry = registry_;
        beacon = beacon_;
    }

    function getEntangled(uint256 id) external view returns (Entangled memory) {
        return entangled[id];
    }

    function createEntangled(
        address seller,
        address token,
        uint256 amount,
        uint256 fee,
        bytes32 termsHash,
        bytes32 programHash,
        bytes32 inputHash,
        uint64 deadline
    ) external payable noReentry returns (uint256 id) {
        if (seller == address(0) || seller == msg.sender || amount == 0 || deadline <= block.timestamp) {
            revert BadValue();
        }
        if (amount + fee > maxAmount[token]) revert OverLimit();
        id = newId(termsHash);
        tasks[id] = Task(msg.sender, seller, token, amount, 0, termsHash, bytes32(0), deadline, State.Sealed);
        entangled[id].programHash = programHash;
        entangled[id].inputHash = inputHash;
        entangled[id].fee = fee;
        emit Created(id, msg.sender, seller, token, amount, termsHash);
        emit TaskCode(id, taskCode(id));
        emit EntangledCreated(id, programHash, inputHash, fee);
        take(token, amount + fee);
    }

    /// The seller commits to its result without showing the digest.
    function commitResult(uint256 id, bytes32 sellerCommit) external noReentry {
        Task storage t = tasks[id];
        if (t.state != State.Sealed || msg.sender != t.seller || block.timestamp > t.deadline) revert NotAllowed();
        uint64 round = beacon.roundAt(block.timestamp + ROUND_DELAY);
        entangled[id].sellerCommit = sellerCommit;
        entangled[id].round = round;
        step(t, State.Committed, PICK_WINDOW);
        emit SellerCommitted(id, round);
    }

    /// Anyone may submit the beacon signature; it decides the pair.
    function assign(uint256 id, bytes calldata signature) external noReentry {
        Task storage t = tasks[id];
        if (t.state != State.Committed || block.timestamp > t.deadline) revert NotAllowed();
        Entangled storage e = entangled[id];
        bytes32 seed = keccak256(abi.encode(beacon.verify(e.round, signature), id));
        (e.verifier[0], e.verifier[1]) = registry.pick(
            seed, t.buyer, t.seller, t.deadline - PICK_WINDOW // the list as it was at the seller's commit
        );
        step(t, State.Assigned, COMMIT_WINDOW);
        emit Assigned(id, e.verifier[0], e.verifier[1]);
    }

    function commitVerdict(uint256 id, bytes32 verdictCommit) external noReentry {
        Task storage t = tasks[id];
        if (t.state != State.Assigned || block.timestamp > t.deadline || verdictCommit == 0) revert NotAllowed();
        Entangled storage e = entangled[id];
        uint256 i = seat(e);
        if (e.commit[i] != 0) revert NotAllowed();
        e.commit[i] = verdictCommit;
        emit VerifierCommitted(id, msg.sender);
        if (e.commit[1 - i] != 0) step(t, State.Revealing, REVEAL_WINDOW);
    }

    /// Seller and verifiers open their commitments. The last reveal settles the task.
    function reveal(uint256 id, bytes32 digest, bytes32 salt) external noReentry {
        Task storage t = tasks[id];
        if (t.state != State.Revealing || block.timestamp > t.deadline || digest == 0) revert NotAllowed();
        Entangled storage e = entangled[id];
        bytes32 expected = keccak256(abi.encode(digest, salt, msg.sender, id));
        if (msg.sender == t.seller) {
            if (e.sellerDigest != 0 || expected != e.sellerCommit) revert NotAllowed();
            e.sellerDigest = digest;
        } else {
            uint256 i = seat(e);
            if (e.digest[i] != 0 || expected != e.commit[i]) revert NotAllowed();
            e.digest[i] = digest;
        }
        emit Revealed(id, msg.sender, digest);
        if (e.sellerDigest != 0 && e.digest[0] != 0 && e.digest[1] != 0) settle(id, t, e);
    }

    /// Anyone may call once the current step is over.
    function timeout(uint256 id) external noReentry {
        Task storage t = tasks[id];
        if (block.timestamp <= t.deadline) revert NotAllowed();
        Entangled storage e = entangled[id];
        if (t.state == State.Sealed || t.state == State.Committed) {
            refund(id, t, e.fee); // nobody was assigned
        } else if (t.state == State.Assigned) {
            escalate(id, t); // a verifier did not commit
        } else if (t.state == State.Revealing) {
            if (e.digest[0] != 0 && e.digest[1] != 0) settle(id, t, e);
            else escalate(id, t); // a verifier did not reveal
        } else if (t.state == State.Escalated) {
            // Silent arbiter: nothing was proven, so the seller is not paid.
            refund(id, t, e.fee);
        } else {
            revert NotAllowed();
        }
    }

    /// The arbiter decides an escalated task and removes the faulty verifier in the registry.
    /// `verifierRight` names the verifiers that did the work correctly: they keep their fee.
    function arbitrate(uint256 id, bool paySeller, bool[2] calldata verifierRight) external noReentry {
        Task storage t = tasks[id];
        if (t.state != State.Escalated || msg.sender != arbiter || block.timestamp > t.deadline) revert NotAllowed();
        Entangled storage e = entangled[id];
        uint256 rest = e.fee;
        for (uint256 i = 0; i < 2; i++) {
            if (!verifierRight[i] || e.digest[i] == 0) continue; // nothing revealed, nothing earned
            credit[t.token][e.verifier[i]] += e.fee / 2;
            rest -= e.fee / 2;
        }
        close(id, t, rest + (paySeller ? 0 : t.amount), paySeller ? t.amount : 0);
    }

    function settle(uint256 id, Task storage t, Entangled storage e) private {
        if (e.digest[0] != e.digest[1]) return escalate(id, t);
        uint256 half = e.fee / 2;
        credit[t.token][e.verifier[0]] += half;
        credit[t.token][e.verifier[1]] += half;
        // A seller that never revealed, or revealed another digest, is not paid.
        bool paySeller = e.sellerDigest == e.digest[0];
        t.resultDigest = e.sellerDigest;
        close(id, t, e.fee - 2 * half + (paySeller ? 0 : t.amount), paySeller ? t.amount : 0);
    }

    function refund(uint256 id, Task storage t, uint256 fee) private {
        close(id, t, t.amount + fee, 0);
    }

    function escalate(uint256 id, Task storage t) private {
        step(t, State.Escalated, ARBITER_WINDOW);
        emit Escalated(id);
    }

    function step(Task storage t, State state, uint64 window) private {
        t.state = state;
        t.deadline = uint64(block.timestamp) + window;
    }

    function seat(Entangled storage e) private view returns (uint256) {
        if (msg.sender == e.verifier[0]) return 0;
        if (msg.sender == e.verifier[1]) return 1;
        revert NotAllowed();
    }
}
