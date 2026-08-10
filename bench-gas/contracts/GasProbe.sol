// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

// Measurement rig for the gas decomposition. NOT part of the deployed system: it is a
// byte-for-byte mirror of AcceptanceGate.verifyAndRecord / DecisionRegistry.record with
// gasleft() checkpoints added, deployed alongside the real contracts on the same chain and
// reading the SAME live verifier and governance state.
//
// It has its own registry instance because the production registry accepts writes only from
// the production gate. Same bytecode shape, same cold-slot cost.
//
// gasleft() itself costs gas (GAS opcode + the arithmetic), so the probe's total is HIGHER
// than the production path's. Both totals are measured per proof and reported, so the
// instrumentation overhead is visible rather than assumed away.

interface IGroth16Verifier {
    function verifyProof(
        uint256[2] calldata a, uint256[2][2] calldata b, uint256[2] calldata c,
        uint256[23] calldata input
    ) external view returns (bool);
}

interface IGovernanceView {
    function governanceVectorHash() external view returns (bytes32);
    function isApprovedValidFor(uint256 duration) external view returns (bool);
}

contract DecisionRegistryProbe {
    struct Decision { bool exists; bool outcome; uint256 timestamp; address verifier; bytes32 governanceVectorHash; }
    mapping(bytes32 => Decision) public decisions;
    address public immutable gate;

    event DecisionRecorded(bytes32 indexed stmtHash, bool outcome, bytes32 governanceVectorHash);

    constructor(address _gate) { gate = _gate; }

    /// @dev Mirrors DecisionRegistry.record, splitting the SSTORE from the LOG.
    function record(bytes32 stmtHash, bool outcome, bytes32 governanceVectorHash)
        external returns (uint256 storeGas, uint256 eventGas)
    {
        require(msg.sender == gate, "DecisionRegistry: caller is not the acceptance gate");
        require(!decisions[stmtHash].exists, "DecisionRegistry: stmtHash already recorded");
        uint256 g0 = gasleft();
        decisions[stmtHash] = Decision(true, outcome, block.timestamp, msg.sender, governanceVectorHash);
        uint256 g1 = gasleft();
        emit DecisionRecorded(stmtHash, outcome, governanceVectorHash);
        uint256 g2 = gasleft();
        storeGas = g0 - g1;
        eventGas = g1 - g2;
    }
}

contract AcceptanceGateProbe {
    uint256 public constant ISSUANCE_FUTURE_SKEW = 5 minutes;
    uint256 public constant ISSUANCE_MAX_AGE = 90 days;

    IGroth16Verifier public immutable verifier;
    IGovernanceView public immutable governance;
    DecisionRegistryProbe public immutable registry;

    /// @notice Per-stage gas, emitted so one transaction yields the whole decomposition.
    // classAread is the SLOAD of governanceVectorHash (via staticcall). It is split out
    // because the decision is stamped with that hash regardless of whether CLASS A checks
    // it — counting it as part of the check would overstate what the binding costs.
    event Stages(uint256 pairing, uint256 classAread, uint256 classAhash, uint256 classC, uint256 call, uint256 store, uint256 evt);

    constructor(address _verifier, address _governance, address _registry) {
        verifier = IGroth16Verifier(_verifier);
        governance = IGovernanceView(_governance);
        registry = DecisionRegistryProbe(_registry);
    }

    function governanceVectorOf(uint256[23] calldata input) public pure returns (uint256[16] memory v) {
        v[0] = input[4];
        v[1] = input[7];  v[2] = input[8];   v[3] = input[9];
        v[4] = input[10]; v[5] = input[11];  v[6] = input[12];
        v[7] = input[13];
        v[8] = input[15]; v[9] = input[16];
        v[10] = input[17]; v[11] = input[18];
        v[12] = input[19]; v[13] = input[20];
        v[14] = input[21]; v[15] = input[22];
    }

    function verifyAndRecord(
        uint256[2] calldata a, uint256[2][2] calldata b, uint256[2] calldata c,
        uint256[23] calldata input
    ) external returns (bytes32 stmtHash, bool outcome) {
        uint256 g0 = gasleft();
        require(verifier.verifyProof(a, b, c, input), "gate: invalid proof");
        uint256 g1 = gasleft();

        // CLASS A — the read, then the keccak over the 16 governance values + comparison.
        bytes32 govHash = governance.governanceVectorHash();
        uint256 g1b = gasleft();
        require(govHash != bytes32(0), "gate: governance vector unset");
        require(keccak256(abi.encode(governanceVectorOf(input))) == govHash, "gate: governance vector mismatch");
        uint256 g2 = gasleft();

        // CLASS C — issuance window + approved validFor lookup.
        uint256 issuanceTime = input[2];
        require(issuanceTime <= block.timestamp + ISSUANCE_FUTURE_SKEW, "gate: issuanceTime in future");
        require(issuanceTime + ISSUANCE_MAX_AGE >= block.timestamp, "gate: issuanceTime too old");
        require(governance.isApprovedValidFor(input[3]), "gate: validFor not approved");
        uint256 g3 = gasleft();

        stmtHash = bytes32(input[1]);
        outcome = input[0] == 1;
        (uint256 storeGas, uint256 eventGas) = registry.record(stmtHash, outcome, govHash);
        uint256 g4 = gasleft();

        // (g3 - g4) covers the external call plus the callee's work; the callee reports its
        // own SSTORE and LOG, so the remainder is the CALL overhead itself.
        emit Stages(g0 - g1, g1 - g1b, g1b - g2, g2 - g3, (g3 - g4) - storeGas - eventGas, storeGas, eventGas);
    }

    /// @notice CLASS A hashing cost as a function of vector length (step 5). Packed encoding
    ///         gives exactly 32*N bytes, the same layout abi.encode produces for uint256[16].
    function hashWords(uint256[] calldata v) external pure returns (bytes32) {
        return keccak256(abi.encodePacked(v));
    }
}
