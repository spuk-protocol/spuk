// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.39;

import {SpukEscrow} from "../src/SpukEscrow.sol";
import {IBeacon, SpukEntanglement} from "../src/SpukEntanglement.sol";
import {VerifierRegistry} from "../src/VerifierRegistry.sol";

interface Vm {
    function prank(address) external;
    function warp(uint256) external;
    function deal(address, uint256) external;
}

// Test stand-in for drand: any non empty signature is accepted. Never deploy it.
contract MockBeacon is IBeacon {
    function roundAt(uint256 timestamp) external pure returns (uint64) {
        return uint64(timestamp / 3 + 1);
    }

    function verify(uint64 round, bytes calldata signature) external pure returns (bytes32) {
        require(signature.length != 0);
        return keccak256(abi.encode(round, signature));
    }
}

contract SpukEntanglementTest {
    Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    address constant ETH = address(0);
    address constant BUYER = address(0xB1);
    address constant SELLER = address(0x5E);
    address constant ARBITER = address(0xA2);
    bytes32 constant RIGHT = keccak256("right");
    bytes32 constant WRONG = keccak256("wrong");

    VerifierRegistry registry = new VerifierRegistry(address(this));
    SpukEntanglement escrow = new SpukEntanglement(ARBITER, 500, registry, new MockBeacon());

    function setUp() public {
        for (uint160 i = 1; i <= 5; i++) {
            registry.add(address(0xF00 + i), bytes32(uint256(i)), "https://example.invalid");
        }
        vm.deal(BUYER, 100 ether);
        // The tests lock 1 ether and a fee: raise the limit the contract starts with.
        vm.prank(ARBITER);
        escrow.setMaxAmount(ETH, 10 ether);
    }

    function commitment(bytes32 digest, address who, uint256 id) internal pure returns (bytes32) {
        return keccak256(abi.encode(digest, bytes32("salt"), who, id));
    }

    function created() internal returns (uint256) {
        vm.prank(BUYER);
        return escrow.createEntangled{value: 1.02 ether}(
            SELLER, ETH, 1 ether, 0.02 ether, 0, bytes32("program"), bytes32("input"), uint64(block.timestamp + 1 days)
        );
    }

    function assigned(bytes32 sellerDigest) internal returns (uint256 id, address a, address b) {
        id = created();
        vm.prank(SELLER);
        escrow.commitResult(id, commitment(sellerDigest, SELLER, id));
        escrow.assign(id, abi.encode(id, block.timestamp));
        SpukEntanglement.Entangled memory e = escrow.getEntangled(id);
        return (id, e.verifier[0], e.verifier[1]);
    }

    function commit(uint256 id, address who, bytes32 digest) internal {
        vm.prank(who);
        escrow.commitVerdict(id, commitment(digest, who, id));
    }

    function open(uint256 id, address who, bytes32 digest) internal {
        vm.prank(who);
        escrow.reveal(id, digest, bytes32("salt"));
    }

    function run(bytes32 ds, bytes32 d1, bytes32 d2) internal returns (uint256 id, address a, address b) {
        (id, a, b) = assigned(ds);
        commit(id, a, d1);
        commit(id, b, d2);
        open(id, SELLER, ds);
        open(id, a, d1);
        open(id, b, d2);
    }

    function credit(address who) internal view returns (uint256) {
        return escrow.credit(ETH, who);
    }

    function state(uint256 id) internal view returns (SpukEscrow.State s) {
        (,,,,,,,, s) = escrow.tasks(id);
    }

    function denied(address who, bytes memory data) internal {
        vm.prank(who);
        (bool ok,) = address(escrow).call(data);
        require(!ok, "was allowed");
    }

    function testMatchPaysSellerAndVerifiers() public {
        (uint256 id, address a, address b) = run(RIGHT, RIGHT, RIGHT);
        require(a != b && state(id) == SpukEscrow.State.Closed);
        require(credit(SELLER) == 1 ether && credit(BUYER) == 0);
        require(credit(a) == 0.01 ether && credit(b) == 0.01 ether);
    }

    function testWrongSellerIsRefundedToBuyer() public {
        (, address a,) = run(WRONG, RIGHT, RIGHT);
        require(credit(SELLER) == 0 && credit(BUYER) == 1 ether && credit(a) == 0.01 ether);
    }

    function testDisagreementGoesToArbiter() public {
        (uint256 id,,) = run(RIGHT, RIGHT, WRONG);
        require(state(id) == SpukEscrow.State.Escalated && credit(SELLER) == 0);
        denied(BUYER, abi.encodeCall(escrow.arbitrate, (id, false, [false, false])));
        address[2] memory pair = escrow.getEntangled(id).verifier;
        vm.prank(ARBITER);
        escrow.arbitrate(id, true, [true, false]);
        require(credit(SELLER) == 1 ether && credit(BUYER) == 0.01 ether);
        require(credit(pair[0]) == 0.01 ether && credit(pair[1]) == 0); // only the right one is paid
    }

    function testArbiterCannotPayAVerifierThatRevealedNothing() public {
        (uint256 id, address a, address b) = assigned(RIGHT);
        commit(id, a, RIGHT);
        vm.warp(block.timestamp + 1 hours + 1);
        escrow.timeout(id);
        vm.prank(ARBITER);
        escrow.arbitrate(id, false, [true, true]);
        require(credit(a) == 0 && credit(b) == 0 && credit(BUYER) == 1.02 ether);
    }

    // The owner sees the beacon value before assign: changing the list then must not move the choice.
    function testListChangesAfterCommitDoNotMoveThePair() public {
        uint256 id = created();
        vm.prank(SELLER);
        escrow.commitResult(id, commitment(RIGHT, SELLER, id));
        uint256 committedAt = block.timestamp;
        bytes memory signature = abi.encode(id);
        bytes32 seed = keccak256(abi.encode(escrow.beacon().verify(escrow.getEntangled(id).round, signature), id));
        (address a, address b) = registry.pick(seed, BUYER, SELLER, committedAt);
        vm.warp(committedAt + 10);
        registry.remove(a);
        registry.add(address(0xF99), bytes32("k"), "");
        escrow.assign(id, signature);
        address[2] memory pair = escrow.getEntangled(id).verifier;
        require(pair[0] == a && pair[1] == b);
    }

    function testRemovedVerifierCannotReturn() public {
        registry.remove(address(0xF01));
        try registry.add(address(0xF01), bytes32("k"), "") {
            revert("was allowed");
        } catch {}
    }

    function testSilentArbiterRefundsBuyer() public {
        (uint256 id,,) = run(RIGHT, RIGHT, WRONG);
        vm.warp(block.timestamp + 7 days + 1);
        escrow.timeout(id);
        require(credit(SELLER) == 0 && credit(BUYER) == 1.02 ether);
    }

    // A verifier that copies the other's commitment or waits for its digest gains nothing.
    function testCopiedCommitmentCannotBeOpened() public {
        (uint256 id, address a, address b) = assigned(RIGHT);
        commit(id, a, RIGHT);
        vm.prank(b);
        escrow.commitVerdict(id, commitment(RIGHT, a, id)); // the same bytes as a's
        open(id, a, RIGHT);
        denied(b, abi.encodeCall(escrow.reveal, (id, RIGHT, bytes32("salt"))));
    }

    function testSellerDigestCannotBeRevealedBeforeBothCommit() public {
        (uint256 id, address a,) = assigned(RIGHT);
        commit(id, a, RIGHT);
        denied(SELLER, abi.encodeCall(escrow.reveal, (id, RIGHT, bytes32("salt"))));
    }

    function testSellerThatHidesIsNotPaidAndVerifiersAre() public {
        (uint256 id, address a, address b) = assigned(RIGHT);
        commit(id, a, RIGHT);
        commit(id, b, RIGHT);
        open(id, a, RIGHT);
        open(id, b, RIGHT);
        vm.warp(block.timestamp + 30 minutes + 1);
        escrow.timeout(id);
        require(credit(SELLER) == 0 && credit(BUYER) == 1 ether && credit(a) == 0.01 ether);
    }

    function testMissingVerifierEscalates() public {
        (uint256 id, address a,) = assigned(RIGHT);
        commit(id, a, RIGHT);
        vm.warp(block.timestamp + 1 hours + 1);
        escrow.timeout(id);
        require(state(id) == SpukEscrow.State.Escalated);
    }

    function testNoDeliveryOrNoBeaconRefunds() public {
        uint256 first = created();
        vm.warp(block.timestamp + 1 days + 1);
        escrow.timeout(first);
        uint256 second = created();
        vm.prank(SELLER);
        escrow.commitResult(second, commitment(RIGHT, SELLER, second));
        vm.warp(block.timestamp + 1 hours + 1);
        escrow.timeout(second);
        require(credit(BUYER) == 2.04 ether && credit(SELLER) == 0);
    }

    // Otherwise the seller could be paid without any verifier.
    function testBuyerConfirmsFunctionsRejectEntangledTasks() public {
        uint256 id = created();
        denied(BUYER, abi.encodeCall(escrow.release, (id)));
        denied(SELLER, abi.encodeCall(escrow.deliver, (id, RIGHT)));
        vm.warp(block.timestamp + 2 days);
        denied(BUYER, abi.encodeCall(escrow.expire, (id)));
    }

    function testStrangersCannotActAsVerifier() public {
        (uint256 id,,) = assigned(RIGHT);
        denied(address(0xBAD), abi.encodeCall(escrow.commitVerdict, (id, RIGHT)));
    }

    function testBuyerAndSellerAreNeverPicked() public {
        registry.add(BUYER, bytes32("k"), "");
        registry.add(SELLER, bytes32("k"), "");
        for (uint256 i = 0; i < 50; i++) {
            (address a, address b) = registry.pick(keccak256(abi.encode(i)), BUYER, SELLER, block.timestamp);
            require(a != b && a != BUYER && a != SELLER && b != BUYER && b != SELLER);
        }
    }

    function testRegistryOnlyOwnerAndRemove() public {
        vm.prank(BUYER);
        try registry.add(BUYER, bytes32("k"), "") {
            revert("was allowed");
        } catch {}
        for (uint160 i = 1; i <= 4; i++) {
            registry.remove(address(0xF00 + i));
        }
        try registry.pick(0, BUYER, SELLER, block.timestamp) {
            revert("was allowed");
        } catch {}
    }

    // The limit counts the payment and the verifier fee together.
    function testLimitCountsTheFee() public {
        vm.prank(ARBITER);
        escrow.setMaxAmount(ETH, 1.02 ether);
        created(); // exactly 1 ether and a fee of 0.02 ether
        vm.prank(ARBITER);
        escrow.setMaxAmount(ETH, 1.02 ether - 1);
        vm.prank(BUYER);
        try escrow.createEntangled{value: 1.02 ether}(
            SELLER, ETH, 1 ether, 0.02 ether, 0, bytes32("program"), bytes32("input"), uint64(block.timestamp + 1 days)
        ) {
            revert("over the limit was allowed");
        } catch {}
    }

    // Self review finding T1: a seller that never sends the package must not earn anything.
    function testIdleSellerGetsNothing() public {
        (uint256 id,,) = assigned(RIGHT); // no verifier ever receives the task
        vm.warp(block.timestamp + 1 hours + 1);
        escrow.timeout(id);
        vm.warp(block.timestamp + 7 days + 1);
        escrow.timeout(id);
        require(credit(SELLER) == 0 && credit(BUYER) == 1.02 ether);
    }

    // Holds only if at least one of the two verifiers is honest.
    // Run with --fuzz-runs 1000.
    function testFuzzWrongResultIsNeverPaid(uint8 cheat, bool firstIsHonest) public {
        bytes32 lie = cheat % 3 == 0 ? WRONG : cheat % 3 == 1 ? RIGHT : keccak256("other");
        run(WRONG, firstIsHonest ? RIGHT : lie, firstIsHonest ? lie : RIGHT);
        require(credit(SELLER) == 0, "a wrong result was paid");
    }
}
