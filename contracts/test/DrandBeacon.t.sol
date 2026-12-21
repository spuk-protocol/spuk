// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.39;

import {DrandBeacon} from "../src/DrandBeacon.sol";
import {SpukEntanglement} from "../src/SpukEntanglement.sol";
import {VerifierRegistry} from "../src/VerifierRegistry.sol";
import {DrandFixtures as F} from "./DrandFixtures.sol";

interface Vm {
    function warp(uint256) external;
    function prank(address) external;
    function deal(address, uint256) external;
}

contract DrandBeaconTest {
    Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    DrandBeacon beacon = new DrandBeacon();

    function testRealRoundVerifies() public view {
        require(beacon.verify(F.ROUND_A, F.SIG_A) == keccak256(F.SIG_A));
    }

    function testRejectsEverythingElse() public view {
        rejected(F.ROUND_A + 1, F.SIG_A);
        rejected(F.ROUND_A, F.SIG_B);
        rejected(F.ROUND_A, new bytes(96)); // point at infinity
        rejected(F.ROUND_A, new bytes(95));
        bytes memory flagged = F.SIG_A;
        flagged[0] |= 0x80; // a second encoding of the same point must not pass
        rejected(F.ROUND_A, flagged);
    }

    function testRoundNumbers() public view {
        uint256 genesis = beacon.GENESIS();
        require(beacon.roundAt(genesis) == 1 && beacon.roundAt(genesis + 2) == 1 && beacon.roundAt(genesis + 3) == 2);
    }

    // The escrow assigns verifiers from a real beacon round.
    function testAssignWithRealSignature() public {
        VerifierRegistry registry = new VerifierRegistry(address(this));
        registry.add(address(0xF1), bytes32("k"), "");
        registry.add(address(0xF2), bytes32("k"), "");
        SpukEntanglement escrow = new SpukEntanglement(address(0xA2), 500, registry, beacon);

        // At this time the seller's commit selects exactly ROUND_A.
        vm.warp(beacon.GENESIS() + (F.ROUND_A - 1) * beacon.PERIOD() - escrow.ROUND_DELAY());
        vm.deal(address(0xB1), 1 ether);
        vm.prank(address(0xB1));
        uint256 id = escrow.createEntangled{value: 1000}(
            address(0x5E), address(0), 1000, 0, 0, 0, 0, uint64(block.timestamp + 1 days)
        );
        vm.prank(address(0x5E));
        escrow.commitResult(id, bytes32("c"));
        require(escrow.getEntangled(id).round == F.ROUND_A);
        escrow.assign(id, F.SIG_A);
        require(escrow.getEntangled(id).verifier[0] != address(0));
    }

    function rejected(uint64 round, bytes memory signature) internal view {
        try beacon.verify{gas: 2_000_000}(round, signature) returns (bytes32) {
            revert("accepted");
        } catch {}
    }
}
