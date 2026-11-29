// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

/// @title InstanceRegistry (FM-4, FM-11)
/// @notice SIMULATED / PROTOTYPE, testnets only. The on-chain half of the THEOS-IS ChainAdapter seam
///         (theos-is/src/adapter/types.ts): instances and their owners, manifest hashes + versions, rollback
///         points, DIDs with controller keys, key revocation, and federation consents between instances.
/// @dev    Hashes and ids only, never content or personal data (docs/plan.md): an instance id, a DID, a manifest
///         and a data type are passed as bytes32 (the adapter hashes the off-chain string, e.g.
///         keccak256("did:firma:<uuid>")). No value, no tokens, no upgrade proxy, no admin over instances.
contract InstanceRegistry {
    struct Instance {
        address owner;
        address anchorKey;
    }

    struct Manifest {
        bytes32 manifestHash;
        bytes32 version;
        uint64 blockNumber;
        bool rollbackPoint;
    }

    mapping(bytes32 instanceId => Instance) internal _instances;
    /// @notice Two-step owner transfer (FM-11): the proposed new owner, until it accepts.
    mapping(bytes32 instanceId => address) public pendingOwnerOf;
    mapping(bytes32 instanceId => Manifest[]) internal _manifests;
    mapping(bytes32 instanceId => mapping(bytes32 version => bool)) public versionUsed;
    /// @notice DID hash => controller key. A DID belongs to exactly one instance.
    mapping(bytes32 didHash => address) public didController;
    mapping(bytes32 didHash => bytes32) public didInstance;
    /// @notice Keys this instance has used (its anchor key and its DID controller keys); only these can be revoked.
    mapping(bytes32 instanceId => mapping(address key => bool)) public isInstanceKey;
    /// @notice Revocation is final: a revoked key never comes back for that instance.
    mapping(bytes32 instanceId => mapping(address key => bool)) public isKeyRevoked;
    /// @notice from => to => data type => granted.
    mapping(bytes32 from => mapping(bytes32 to => mapping(bytes32 dataType => bool))) public hasConsent;

    event InstanceRegistered(bytes32 indexed instanceId, address indexed owner, address indexed anchorKey);
    event ManifestSet(bytes32 indexed instanceId, bytes32 indexed manifestHash, bytes32 version, uint256 index);
    event RollbackPointMarked(bytes32 indexed instanceId, uint256 indexed index, bytes32 manifestHash);
    event DidRegistered(bytes32 indexed instanceId, bytes32 indexed didHash, address indexed controllerKey);
    event KeyRevoked(bytes32 indexed instanceId, address indexed key);
    event AnchorKeySet(bytes32 indexed instanceId, address indexed previousKey, address indexed newKey);
    event InstanceOwnershipTransferStarted(
        bytes32 indexed instanceId, address indexed owner, address indexed pendingOwner
    );
    event InstanceOwnershipTransferred(
        bytes32 indexed instanceId, address indexed previousOwner, address indexed newOwner
    );
    event ConsentGranted(bytes32 indexed from, bytes32 indexed to, bytes32 indexed dataType);
    event ConsentRevoked(bytes32 indexed from, bytes32 indexed to, bytes32 indexed dataType);

    error ZeroValue();
    error InstanceExists();
    error UnknownInstance();
    error NotOwner();
    error AnchorKeyIsOwner();
    error VersionUsed();
    error BadIndex();
    error DidExists();
    error KeyRevokedAlready();
    error UnknownKey();
    error SameInstance();
    error ConsentExists();
    error NoConsent();
    error AnchorKeyActive();
    error KeyInUse();
    error NotPendingOwner();

    modifier onlyOwner(bytes32 instanceId) {
        address o = _instances[instanceId].owner;
        if (o == address(0)) revert UnknownInstance();
        if (o != msg.sender) revert NotOwner();
        _;
    }

    // ---- instances -------------------------------------------------------------------------------------------

    /// @notice The instance id a registrant gets for `salt` (FM-11): keccak256(abi.encode(registrant, salt)). The
    ///         id is bound to its first owner, so nobody can claim another operator's id first; it stays the same
    ///         after an owner transfer. The adapter passes the hash of its off-chain id string as `salt`.
    function instanceIdFor(address registrant, bytes32 salt) public pure returns (bytes32) {
        return keccak256(abi.encode(registrant, salt));
    }

    /// @notice Register an instance with id `instanceIdFor(msg.sender, salt)`; the caller becomes its owner.
    ///         `anchorKey` may only post anchors (AuditAnchor) and must differ from the owner (admin keys separate,
    ///         docs/plan.md).
    function registerInstance(bytes32 salt, address anchorKey) external returns (bytes32 instanceId) {
        if (salt == bytes32(0) || anchorKey == address(0)) revert ZeroValue();
        instanceId = instanceIdFor(msg.sender, salt);
        if (_instances[instanceId].owner != address(0)) revert InstanceExists();
        if (anchorKey == msg.sender) revert AnchorKeyIsOwner();
        _instances[instanceId] = Instance({owner: msg.sender, anchorKey: anchorKey});
        isInstanceKey[instanceId][anchorKey] = true;
        emit InstanceRegistered(instanceId, msg.sender, anchorKey);
    }

    /// @notice Owner only, step 1 of an operator handover: propose `newOwner` (address(0) cancels a proposal).
    ///         The new owner must not be one of the instance's keys (admin keys separate).
    function transferInstanceOwnership(bytes32 instanceId, address newOwner) external onlyOwner(instanceId) {
        if (newOwner != address(0) && isInstanceKey[instanceId][newOwner]) revert KeyInUse();
        pendingOwnerOf[instanceId] = newOwner;
        emit InstanceOwnershipTransferStarted(instanceId, msg.sender, newOwner);
    }

    /// @notice Step 2: the proposed owner accepts and becomes the owner; the instance id does not change.
    function acceptInstanceOwnership(bytes32 instanceId) external {
        address pending = pendingOwnerOf[instanceId];
        if (pending == address(0) || pending != msg.sender) revert NotPendingOwner();
        // A key added after the proposal (e.g. a DID controller) must still not become the owner.
        if (isInstanceKey[instanceId][msg.sender]) revert KeyInUse();
        address previous = _instances[instanceId].owner;
        _instances[instanceId].owner = msg.sender;
        delete pendingOwnerOf[instanceId];
        emit InstanceOwnershipTransferred(instanceId, previous, msg.sender);
    }

    /// @notice Owner only: set the hash + version of the instance's signed manifest (the manifest stays off-chain).
    ///         Every version stays on-chain; a version can be set once.
    function setManifest(bytes32 instanceId, bytes32 manifestHash, bytes32 version) external onlyOwner(instanceId) {
        if (manifestHash == bytes32(0) || version == bytes32(0)) revert ZeroValue();
        if (versionUsed[instanceId][version]) revert VersionUsed();
        versionUsed[instanceId][version] = true;
        _manifests[instanceId].push(
            Manifest({
                manifestHash: manifestHash, version: version, blockNumber: uint64(block.number), rollbackPoint: false
            })
        );
        emit ManifestSet(instanceId, manifestHash, version, _manifests[instanceId].length - 1);
    }

    /// @notice Owner only: mark an earlier (or the current) manifest as a known-good rollback point.
    function markRollbackPoint(bytes32 instanceId, uint256 index) external onlyOwner(instanceId) {
        Manifest[] storage m = _manifests[instanceId];
        if (index >= m.length) revert BadIndex();
        m[index].rollbackPoint = true;
        emit RollbackPointMarked(instanceId, index, m[index].manifestHash);
    }

    // ---- DIDs and keys -------------------------------------------------------------------------------------

    /// @notice Owner only: register a DID (its hash) of this instance with its controller key. The controller key
    ///         must differ from the owner, the anchor key and a proposed owner (keys separate, FM-11).
    function registerDid(bytes32 instanceId, bytes32 didHash, address controllerKey) external onlyOwner(instanceId) {
        if (didHash == bytes32(0) || controllerKey == address(0)) revert ZeroValue();
        if (didController[didHash] != address(0)) revert DidExists();
        if (isKeyRevoked[instanceId][controllerKey]) revert KeyRevokedAlready();
        if (
            controllerKey == msg.sender || controllerKey == _instances[instanceId].anchorKey
                || controllerKey == pendingOwnerOf[instanceId]
        ) revert KeyInUse();
        didController[didHash] = controllerKey;
        didInstance[didHash] = instanceId;
        isInstanceKey[instanceId][controllerKey] = true;
        emit DidRegistered(instanceId, didHash, controllerKey);
    }

    /// @notice Owner only: revoke a key of this instance (its anchor key or a DID controller key). Final.
    function revokeKey(bytes32 instanceId, address key) external onlyOwner(instanceId) {
        if (!isInstanceKey[instanceId][key]) revert UnknownKey();
        if (isKeyRevoked[instanceId][key]) revert KeyRevokedAlready();
        isKeyRevoked[instanceId][key] = true;
        emit KeyRevoked(instanceId, key);
    }

    /// @notice Owner only: set a new anchor key after the current one is revoked (key compromise or rotation,
    ///         FM-11). The new key must be fresh for this instance (never its anchor or controller key, not revoked)
    ///         and must differ from the owner and a proposed owner.
    function setAnchorKey(bytes32 instanceId, address newKey) external onlyOwner(instanceId) {
        if (newKey == address(0)) revert ZeroValue();
        address previous = _instances[instanceId].anchorKey;
        if (!isKeyRevoked[instanceId][previous]) revert AnchorKeyActive();
        if (newKey == msg.sender) revert AnchorKeyIsOwner();
        if (isInstanceKey[instanceId][newKey] || newKey == pendingOwnerOf[instanceId]) revert KeyInUse();
        _instances[instanceId].anchorKey = newKey;
        isInstanceKey[instanceId][newKey] = true;
        emit AnchorKeySet(instanceId, previous, newKey);
    }

    // ---- federation consents -------------------------------------------------------------------------------

    /// @notice Owner of `from` only: grant instance `to` access to one data type of `from`.
    function grantConsent(bytes32 from, bytes32 to, bytes32 dataType) external onlyOwner(from) {
        _consentArgs(from, to, dataType);
        if (hasConsent[from][to][dataType]) revert ConsentExists();
        hasConsent[from][to][dataType] = true;
        emit ConsentGranted(from, to, dataType);
    }

    /// @notice Owner of `from` only: revoke that consent.
    function revokeConsent(bytes32 from, bytes32 to, bytes32 dataType) external onlyOwner(from) {
        _consentArgs(from, to, dataType);
        if (!hasConsent[from][to][dataType]) revert NoConsent();
        hasConsent[from][to][dataType] = false;
        emit ConsentRevoked(from, to, dataType);
    }

    function _consentArgs(bytes32 from, bytes32 to, bytes32 dataType) internal view {
        if (dataType == bytes32(0)) revert ZeroValue();
        if (from == to) revert SameInstance();
        if (_instances[to].owner == address(0)) revert UnknownInstance();
    }

    // ---- reads ---------------------------------------------------------------------------------------------

    function ownerOf(bytes32 instanceId) external view returns (address) {
        return _instances[instanceId].owner;
    }

    function anchorKeyOf(bytes32 instanceId) external view returns (address) {
        return _instances[instanceId].anchorKey;
    }

    /// @notice The anchor key, if it is set and not revoked; else address(0).
    function activeAnchorKey(bytes32 instanceId) external view returns (address) {
        address k = _instances[instanceId].anchorKey;
        return isKeyRevoked[instanceId][k] ? address(0) : k;
    }

    function manifestCount(bytes32 instanceId) external view returns (uint256) {
        return _manifests[instanceId].length;
    }

    function manifestAt(bytes32 instanceId, uint256 index) external view returns (Manifest memory) {
        if (index >= _manifests[instanceId].length) revert BadIndex();
        return _manifests[instanceId][index];
    }

    /// @notice The current (latest) manifest; reverts if none is set.
    function currentManifest(bytes32 instanceId) external view returns (Manifest memory) {
        uint256 n = _manifests[instanceId].length;
        if (n == 0) revert BadIndex();
        return _manifests[instanceId][n - 1];
    }
}
