// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.39;

import {BLS2} from "../lib/bls-solidity/src/libraries/BLS2.sol";
import {IBeacon} from "./SpukEntanglement.sol";

/// drand quicknet as the randomness beacon. Hash-to-curve and pairing come from
/// randa-mu/bls-solidity v0.3.0 (archived upstream, reviewed only by this project).
contract DrandBeacon is IBeacon {
    uint256 public constant GENESIS = 1692803367;
    uint256 public constant PERIOD = 3;
    bytes constant DST = "BLS_SIG_BLS12381G1_XMD:SHA-256_SSWU_RO_NUL_";
    // Chain 52db9ba70e0cc0f6eaf7803dd07447a1f5477735fd3f661792ba94600c84e971, uncompressed.
    bytes constant PUBLIC_KEY =
        hex"03cf0f2896adee7eb8b5f01fcad3912212c437e0073e911fb90022d3e760183c8c4b450b6a0a6c3ac6a5776a2d1064510d1fec758c921cc22b0e17e63aaf4bcb5ed66304de9cf809bd274ca73bab4af5a6e9c76a4bc09e76eae8991ef5ece45a01a714f2edb74119a2f2b0d5a7c75ba902d163700a61bc224ededd8e63aef7be1aaf8e93d7a9718b047ccddb3eb5d68b0e5db2b6bfbb01c867749cadffca88b36c24f3012ba09fc4d3022c5c37dce0f977d3adb5d183c7477c442b1f04515273";

    /// Round r is published at GENESIS + (r - 1) * PERIOD.
    function roundAt(uint256 timestamp) external pure returns (uint64) {
        return timestamp <= GENESIS ? 1 : uint64((timestamp - GENESIS) / PERIOD + 1);
    }

    /// `signature` is the uncompressed G1 point, 96 bytes. One round has one valid value.
    function verify(uint64 round, bytes calldata signature) external view returns (bytes32) {
        (bool paired, bool called) = BLS2.verifySingle(
            BLS2.g1Unmarshal(signature),
            BLS2.g2Unmarshal(PUBLIC_KEY),
            BLS2.hashToPoint(DST, abi.encodePacked(sha256(abi.encodePacked(round))))
        );
        require(called && paired, "bad signature");
        return keccak256(signature);
    }
}
