// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.39;

// Two real drand quicknet rounds.
library DrandFixtures {
    uint64 constant ROUND_A = 34865808;
    bytes constant SIG_A = hex"095bbfadc9d5ecc82b5b4acd9b7b3752dbdb0c66786d40428ad973f27474ef78c92c498c1c0be3b748170334dd58df0b084b8a6a005372c89b0ccee57d0434d0af69af356d1dbfa96ad1f5f15b2ee1245eb0adeeb3be7e7ea0f59cd82eb2a692";
    bytes constant SIG_B = hex"0a533283fb54fe18671bc29d3094b14a2886456d47a1597075a16aac398c99da93d7bbce96955c3ac5f2e73b4e124ae4145eea3b8a61660768c69e5e479e55acbc0eeb11bd24cbae8dd49a7a9f696cbc123ba2fc2a3c0ce01c7633d20477d5f3";
}
