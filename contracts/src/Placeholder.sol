// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

/// @title Placeholder (FM-1 CI baseline)
/// @notice SIMULATED / PROTOTYPE. Keeps the Foundry build and test jobs running until FM-4 adds the real
///         contracts. Stores only a bytes32 hash, never content. No value, no tokens.
contract Placeholder {
    event Pinged(address indexed caller, bytes32 indexed hash);

    bytes32 public lastHash;

    function ping(bytes32 hash) external {
        lastHash = hash;
        emit Pinged(msg.sender, hash);
    }
}
