// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {InstanceRegistry} from "./InstanceRegistry.sol";

/// @title AuditAnchor (FM-4, FM-11)
/// @notice SIMULATED / PROTOTYPE, testnets only. An instance's anchor key posts one Merkle root per batch of
///         INSERT-only trace events; each trace keeps its proof off-chain (firmamint_attestation_id). The contract
///         owner can pause anchoring (kill switch level 2, docs/plan.md). No value, no tokens, no upgrade proxy.
/// @dev    Merkle rules match theos-is/src/merkle.ts (FM-3) exactly:
///           leaf = sha256(0x00 || canonical trace JSON)   (computed off-chain; passed in as `leaf`)
///           node = sha256(0x01 || min(a, b) || max(a, b))  (sorted pairs: no left/right flags in a proof)
///         An odd node moves up unchanged, so the verifier needs nothing extra for it.
contract AuditAnchor {
    struct Anchor {
        bytes32 root;
        uint32 count;
        uint64 blockNumber;
    }

    InstanceRegistry public immutable registry;
    address public owner;
    /// @notice Two-step ownership transfer (FM-11): the proposed new owner, until it accepts.
    address public pendingOwner;
    bool public paused;

    mapping(bytes32 instanceId => mapping(bytes32 batchId => Anchor)) internal _anchors;

    event BatchAnchored(
        bytes32 indexed instanceId, bytes32 indexed batchId, bytes32 root, uint32 count, address indexed anchorKey
    );
    event Paused(address indexed by);
    event Unpaused(address indexed by);
    event OwnershipTransferStarted(address indexed previousOwner, address indexed newOwner);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);

    error NotOwner();
    error IsPaused();
    error NotPaused();
    error NotAnchorKey();
    error AnchorKeyRevoked();
    error ZeroValue();
    error BatchExists();
    error NotPendingOwner();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(InstanceRegistry registry_) {
        if (address(registry_) == address(0)) revert ZeroValue();
        registry = registry_;
        owner = msg.sender;
        emit OwnershipTransferred(address(0), msg.sender);
    }

    /// @notice The instance's anchor key only (not revoked), while not paused: post one batch's Merkle root.
    function anchorBatch(bytes32 instanceId, bytes32 batchId, bytes32 root, uint32 count) external {
        if (paused) revert IsPaused();
        if (msg.sender != registry.anchorKeyOf(instanceId) || msg.sender == address(0)) revert NotAnchorKey();
        if (registry.isKeyRevoked(instanceId, msg.sender)) revert AnchorKeyRevoked();
        if (batchId == bytes32(0) || root == bytes32(0) || count == 0) revert ZeroValue();
        if (_anchors[instanceId][batchId].root != bytes32(0)) revert BatchExists();
        _anchors[instanceId][batchId] = Anchor({root: root, count: count, blockNumber: uint64(block.number)});
        emit BatchAnchored(instanceId, batchId, root, count, msg.sender);
    }

    /// @notice Does `leaf` (at `leafIndex`) sit, with `proof`, under the root anchored for this instance and batch?
    /// @dev    `leaf` is a hash: the caller must compute it from the trace itself (sha256(0x00 || canonical JSON), as
    ///         theos-is traceLeaf does). With sorted pairs, an inner node plus a shorter proof also reaches the root,
    ///         so a bare leaf hash from someone else proves nothing about a trace; the 0x00 prefix protects only a
    ///         verifier that hashes the trace itself.
    function verifyTrace(bytes32 instanceId, bytes32 batchId, bytes32 leaf, uint256 leafIndex, bytes32[] calldata proof)
        external
        view
        returns (bool)
    {
        Anchor memory a = _anchors[instanceId][batchId];
        if (a.root == bytes32(0) || leafIndex >= a.count) return false;
        return processProof(leaf, proof) == a.root;
    }

    function getAnchor(bytes32 instanceId, bytes32 batchId) external view returns (Anchor memory) {
        return _anchors[instanceId][batchId];
    }

    // ---- kill switch (contract pause by the owner) ---------------------------------------------------------

    function pause() external onlyOwner {
        if (paused) revert IsPaused();
        paused = true;
        emit Paused(msg.sender);
    }

    function unpause() external onlyOwner {
        if (!paused) revert NotPaused();
        paused = false;
        emit Unpaused(msg.sender);
    }

    /// @notice Owner only, step 1: propose `newOwner` (address(0) cancels a proposal). Ownership moves only when
    ///         the new owner calls acceptOwnership, so a typo can't lock the kill switch (FM-11).
    function transferOwnership(address newOwner) external onlyOwner {
        pendingOwner = newOwner;
        emit OwnershipTransferStarted(owner, newOwner);
    }

    /// @notice Step 2: the proposed owner accepts.
    function acceptOwnership() external {
        if (msg.sender != pendingOwner || msg.sender == address(0)) revert NotPendingOwner();
        emit OwnershipTransferred(owner, msg.sender);
        owner = msg.sender;
        pendingOwner = address(0);
    }

    // ---- Merkle (theos-is/src/merkle.ts) -------------------------------------------------------------------

    function hashPair(bytes32 a, bytes32 b) public pure returns (bytes32) {
        return a <= b ? sha256(abi.encodePacked(bytes1(0x01), a, b)) : sha256(abi.encodePacked(bytes1(0x01), b, a));
    }

    function processProof(bytes32 leaf, bytes32[] calldata proof) public pure returns (bytes32 h) {
        h = leaf;
        for (uint256 i = 0; i < proof.length; i++) {
            h = hashPair(h, proof[i]);
        }
    }
}
