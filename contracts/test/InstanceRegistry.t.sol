// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {InstanceRegistry} from "../src/InstanceRegistry.sol";

/// SIMULATED / PROTOTYPE test data: made-up instances, DIDs and manifests (hashes of labels only).
contract InstanceRegistryTest is Test {
    InstanceRegistry internal reg;

    address internal ownerA = makeAddr("SIMULATED owner A");
    address internal ownerB = makeAddr("SIMULATED owner B");
    address internal anchorA = makeAddr("SIMULATED anchor A");
    address internal anchorB = makeAddr("SIMULATED anchor B");
    address internal ctrl1 = makeAddr("SIMULATED controller 1");
    address internal stranger = makeAddr("SIMULATED stranger");

    bytes32 internal constant SALT_A = keccak256("SIMULATED instance A");
    bytes32 internal A;
    bytes32 internal constant SALT_B = keccak256("SIMULATED instance B");
    bytes32 internal B;
    bytes32 internal constant DID1 = keccak256("did:firma:00000000-0000-4000-8000-000000000001");
    bytes32 internal constant V10 = "1.0";
    bytes32 internal constant V11 = "1.1";
    bytes32 internal constant M10 = keccak256("SIMULATED manifest A v1.0");
    bytes32 internal constant M11 = keccak256("SIMULATED manifest B v1.1");
    bytes32 internal constant READINGS = keccak256("SIMULATED data type: water-meter-readings");

    function setUp() public {
        reg = new InstanceRegistry();
        vm.prank(ownerA);
        A = reg.registerInstance(SALT_A, anchorA);
        vm.prank(ownerB);
        B = reg.registerInstance(SALT_B, anchorB);
    }

    // ---- happy paths -----------------------------------------------------------------------------------------

    function test_RegisterInstance() public {
        bytes32 salt = keccak256("SIMULATED instance C");
        bytes32 c = reg.instanceIdFor(address(this), salt);
        assertEq(c, keccak256(abi.encode(address(this), salt)));
        address k = makeAddr("SIMULATED anchor C");
        vm.expectEmit(true, true, true, true, address(reg));
        emit InstanceRegistry.InstanceRegistered(c, address(this), k);
        assertEq(reg.registerInstance(salt, k), c);
        assertEq(reg.ownerOf(c), address(this));
        assertEq(reg.anchorKeyOf(c), k);
        assertEq(reg.activeAnchorKey(c), k);
        assertTrue(reg.isInstanceKey(c, k));
    }

    function test_ManifestVersionsBothVisible() public {
        vm.prank(ownerA);
        reg.setManifest(A, M10, V10);
        vm.startPrank(ownerB);
        reg.setManifest(B, M10, V10);
        vm.expectEmit(true, true, false, true, address(reg));
        emit InstanceRegistry.ManifestSet(B, M11, V11, 1);
        reg.setManifest(B, M11, V11);
        vm.stopPrank();

        assertEq(reg.currentManifest(A).version, V10);
        assertEq(reg.currentManifest(B).version, V11);
        assertEq(reg.currentManifest(B).manifestHash, M11);
        assertEq(reg.manifestCount(B), 2);
        assertEq(reg.manifestAt(B, 0).manifestHash, M10);
    }

    function test_MarkRollbackPoint() public {
        vm.startPrank(ownerA);
        reg.setManifest(A, M10, V10);
        reg.setManifest(A, M11, V11);
        vm.expectEmit(true, true, false, true, address(reg));
        emit InstanceRegistry.RollbackPointMarked(A, 0, M10);
        reg.markRollbackPoint(A, 0);
        vm.stopPrank();
        assertTrue(reg.manifestAt(A, 0).rollbackPoint);
        assertFalse(reg.manifestAt(A, 1).rollbackPoint);
    }

    function test_RegisterDidAndRevokeKey() public {
        vm.startPrank(ownerA);
        vm.expectEmit(true, true, true, true, address(reg));
        emit InstanceRegistry.DidRegistered(A, DID1, ctrl1);
        reg.registerDid(A, DID1, ctrl1);
        assertEq(reg.didController(DID1), ctrl1);
        assertEq(reg.didInstance(DID1), A);

        vm.expectEmit(true, true, false, true, address(reg));
        emit InstanceRegistry.KeyRevoked(A, ctrl1);
        reg.revokeKey(A, ctrl1);
        assertTrue(reg.isKeyRevoked(A, ctrl1));

        // the anchor key can be revoked too; then there is no active anchor key
        reg.revokeKey(A, anchorA);
        vm.stopPrank();
        assertEq(reg.activeAnchorKey(A), address(0));
    }

    function test_ConsentGrantAndRevoke() public {
        vm.startPrank(ownerA);
        vm.expectEmit(true, true, true, true, address(reg));
        emit InstanceRegistry.ConsentGranted(A, B, READINGS);
        reg.grantConsent(A, B, READINGS);
        assertTrue(reg.hasConsent(A, B, READINGS));
        assertFalse(reg.hasConsent(B, A, READINGS)); // directional

        vm.expectEmit(true, true, true, true, address(reg));
        emit InstanceRegistry.ConsentRevoked(A, B, READINGS);
        reg.revokeConsent(A, B, READINGS);
        vm.stopPrank();
        assertFalse(reg.hasConsent(A, B, READINGS));
    }

    // ---- unhappy paths ---------------------------------------------------------------------------------------

    function test_RevertWhen_InstanceExists() public {
        vm.prank(ownerA);
        vm.expectRevert(InstanceRegistry.InstanceExists.selector);
        reg.registerInstance(SALT_A, anchorB);
    }

    function test_RevertWhen_AnchorKeyIsOwner() public {
        vm.prank(stranger);
        vm.expectRevert(InstanceRegistry.AnchorKeyIsOwner.selector);
        reg.registerInstance(keccak256("SIMULATED instance C"), stranger);
    }

    function test_RevertWhen_ZeroValues() public {
        vm.expectRevert(InstanceRegistry.ZeroValue.selector);
        reg.registerInstance(bytes32(0), anchorA);
        vm.expectRevert(InstanceRegistry.ZeroValue.selector);
        reg.registerInstance(keccak256("x"), address(0));
        vm.startPrank(ownerA);
        vm.expectRevert(InstanceRegistry.ZeroValue.selector);
        reg.setManifest(A, bytes32(0), V10);
        vm.expectRevert(InstanceRegistry.ZeroValue.selector);
        reg.registerDid(A, DID1, address(0));
        vm.expectRevert(InstanceRegistry.ZeroValue.selector);
        reg.grantConsent(A, B, bytes32(0));
        vm.stopPrank();
    }

    function test_RevertWhen_NonOwnerCalls() public {
        vm.startPrank(stranger);
        vm.expectRevert(InstanceRegistry.NotOwner.selector);
        reg.setManifest(A, M10, V10);
        vm.expectRevert(InstanceRegistry.NotOwner.selector);
        reg.markRollbackPoint(A, 0);
        vm.expectRevert(InstanceRegistry.NotOwner.selector);
        reg.registerDid(A, DID1, ctrl1);
        vm.expectRevert(InstanceRegistry.NotOwner.selector);
        reg.revokeKey(A, anchorA);
        vm.expectRevert(InstanceRegistry.NotOwner.selector);
        reg.grantConsent(A, B, READINGS);
        vm.stopPrank();
        // the anchor key is not an admin key
        vm.prank(anchorA);
        vm.expectRevert(InstanceRegistry.NotOwner.selector);
        reg.setManifest(A, M10, V10);
    }

    function test_RevertWhen_OtherInstanceOwnerChangesManifestOrConsents() public {
        vm.prank(ownerA);
        reg.grantConsent(A, B, READINGS);
        vm.startPrank(ownerB);
        vm.expectRevert(InstanceRegistry.NotOwner.selector);
        reg.setManifest(A, M11, V11);
        vm.expectRevert(InstanceRegistry.NotOwner.selector);
        reg.revokeConsent(A, B, READINGS); // B can't revoke A's grant
        vm.expectRevert(InstanceRegistry.NotOwner.selector);
        reg.grantConsent(A, B, keccak256("SIMULATED data type: other"));
        vm.expectRevert(InstanceRegistry.NotOwner.selector);
        reg.revokeKey(A, anchorA);
        vm.stopPrank();
        assertTrue(reg.hasConsent(A, B, READINGS));
    }

    function test_RevertWhen_UnknownInstance() public {
        bytes32 nope = keccak256("SIMULATED unknown");
        vm.expectRevert(InstanceRegistry.UnknownInstance.selector);
        reg.setManifest(nope, M10, V10);
        vm.prank(ownerA);
        vm.expectRevert(InstanceRegistry.UnknownInstance.selector);
        reg.grantConsent(A, nope, READINGS);
    }

    function test_RevertWhen_VersionReused() public {
        vm.startPrank(ownerA);
        reg.setManifest(A, M10, V10);
        vm.expectRevert(InstanceRegistry.VersionUsed.selector);
        reg.setManifest(A, M11, V10);
        vm.stopPrank();
    }

    function test_RevertWhen_RollbackIndexOutOfRange() public {
        vm.prank(ownerA);
        vm.expectRevert(InstanceRegistry.BadIndex.selector);
        reg.markRollbackPoint(A, 0);
        vm.expectRevert(InstanceRegistry.BadIndex.selector);
        reg.currentManifest(A);
    }

    function test_RevertWhen_DidTakenOrKeyRevoked() public {
        vm.prank(ownerA);
        reg.registerDid(A, DID1, ctrl1);
        vm.prank(ownerB);
        vm.expectRevert(InstanceRegistry.DidExists.selector); // B can't take over A's DID
        reg.registerDid(B, DID1, ctrl1);

        vm.startPrank(ownerA);
        reg.revokeKey(A, ctrl1);
        vm.expectRevert(InstanceRegistry.KeyRevokedAlready.selector);
        reg.revokeKey(A, ctrl1);
        vm.expectRevert(InstanceRegistry.KeyRevokedAlready.selector); // a revoked key can't control a new DID
        reg.registerDid(A, keccak256("did:firma:00000000-0000-4000-8000-000000000002"), ctrl1);
        vm.expectRevert(InstanceRegistry.UnknownKey.selector);
        reg.revokeKey(A, stranger);
        vm.expectRevert(InstanceRegistry.UnknownKey.selector); // B's anchor key is not A's to revoke
        reg.revokeKey(A, anchorB);
        vm.stopPrank();
    }

    function test_RevertWhen_ConsentStateWrong() public {
        vm.startPrank(ownerA);
        vm.expectRevert(InstanceRegistry.SameInstance.selector);
        reg.grantConsent(A, A, READINGS);
        vm.expectRevert(InstanceRegistry.NoConsent.selector);
        reg.revokeConsent(A, B, READINGS);
        reg.grantConsent(A, B, READINGS);
        vm.expectRevert(InstanceRegistry.ConsentExists.selector);
        reg.grantConsent(A, B, READINGS);
        vm.stopPrank();
    }

    // ---- FM-11: anchor key rotation, owner transfer, id binding, key separation -----------------------------

    function test_RotateAnchorKeyAfterRevoke() public {
        address anchorA2 = makeAddr("SIMULATED anchor A2");
        vm.startPrank(ownerA);
        vm.expectRevert(InstanceRegistry.AnchorKeyActive.selector); // revoke first
        reg.setAnchorKey(A, anchorA2);
        reg.revokeKey(A, anchorA);
        assertEq(reg.activeAnchorKey(A), address(0));
        vm.expectEmit(true, true, true, true, address(reg));
        emit InstanceRegistry.AnchorKeySet(A, anchorA, anchorA2);
        reg.setAnchorKey(A, anchorA2);
        vm.stopPrank();
        assertEq(reg.anchorKeyOf(A), anchorA2);
        assertEq(reg.activeAnchorKey(A), anchorA2);
        assertTrue(reg.isInstanceKey(A, anchorA2));
        assertTrue(reg.isKeyRevoked(A, anchorA)); // old key stays revoked
    }

    function test_RevertWhen_RotateToUsedOrBadKey() public {
        vm.startPrank(ownerA);
        reg.registerDid(A, DID1, ctrl1);
        reg.revokeKey(A, anchorA);
        vm.expectRevert(InstanceRegistry.KeyInUse.selector); // the revoked key itself
        reg.setAnchorKey(A, anchorA);
        vm.expectRevert(InstanceRegistry.KeyInUse.selector); // a DID controller key
        reg.setAnchorKey(A, ctrl1);
        vm.expectRevert(InstanceRegistry.AnchorKeyIsOwner.selector);
        reg.setAnchorKey(A, ownerA);
        vm.expectRevert(InstanceRegistry.ZeroValue.selector);
        reg.setAnchorKey(A, address(0));
        reg.transferInstanceOwnership(A, ownerB);
        vm.expectRevert(InstanceRegistry.KeyInUse.selector); // the proposed owner
        reg.setAnchorKey(A, ownerB);
        vm.stopPrank();
    }

    function test_RevertWhen_NonOwnerRotatesOrTransfers() public {
        vm.prank(ownerA);
        reg.revokeKey(A, anchorA);
        address[3] memory others = [stranger, anchorA, ownerB];
        for (uint256 i = 0; i < others.length; i++) {
            vm.startPrank(others[i]);
            vm.expectRevert(InstanceRegistry.NotOwner.selector);
            reg.setAnchorKey(A, makeAddr("SIMULATED anchor A2"));
            vm.expectRevert(InstanceRegistry.NotOwner.selector);
            reg.transferInstanceOwnership(A, others[i]);
            vm.stopPrank();
        }
        assertEq(reg.ownerOf(A), ownerA);
    }

    function test_TwoStepOwnerTransfer() public {
        address ownerA2 = makeAddr("SIMULATED owner A2");
        vm.expectEmit(true, true, true, true, address(reg));
        emit InstanceRegistry.InstanceOwnershipTransferStarted(A, ownerA, ownerA2);
        vm.prank(ownerA);
        reg.transferInstanceOwnership(A, ownerA2);
        assertEq(reg.ownerOf(A), ownerA); // nothing moves before accept
        assertEq(reg.pendingOwnerOf(A), ownerA2);

        vm.prank(stranger);
        vm.expectRevert(InstanceRegistry.NotPendingOwner.selector);
        reg.acceptInstanceOwnership(A);

        vm.expectEmit(true, true, true, true, address(reg));
        emit InstanceRegistry.InstanceOwnershipTransferred(A, ownerA, ownerA2);
        vm.prank(ownerA2);
        reg.acceptInstanceOwnership(A);
        assertEq(reg.ownerOf(A), ownerA2);
        assertEq(reg.pendingOwnerOf(A), address(0));
        assertEq(reg.anchorKeyOf(A), anchorA); // same id, same anchor key

        vm.prank(ownerA);
        vm.expectRevert(InstanceRegistry.NotOwner.selector); // old owner is out
        reg.setManifest(A, M10, V10);
        vm.prank(ownerA2);
        reg.setManifest(A, M10, V10);
        vm.prank(ownerA2);
        vm.expectRevert(InstanceRegistry.NotPendingOwner.selector); // no second accept
        reg.acceptInstanceOwnership(A);
    }

    function test_OwnerTransferCancelAndKeySeparation() public {
        address ownerA2 = makeAddr("SIMULATED owner A2");
        vm.startPrank(ownerA);
        vm.expectRevert(InstanceRegistry.KeyInUse.selector); // the anchor key can't become the owner
        reg.transferInstanceOwnership(A, anchorA);
        reg.transferInstanceOwnership(A, ownerA2);
        reg.transferInstanceOwnership(A, address(0)); // cancel
        vm.stopPrank();
        vm.prank(ownerA2);
        vm.expectRevert(InstanceRegistry.NotPendingOwner.selector);
        reg.acceptInstanceOwnership(A);
        vm.prank(address(0));
        vm.expectRevert(InstanceRegistry.NotPendingOwner.selector);
        reg.acceptInstanceOwnership(A);
    }

    function test_RevertWhen_RegistrationTakesSomeoneElsesId() public {
        // ownerB uses ownerA's salt: it gets its own, different id, never A.
        vm.prank(ownerB);
        bytes32 got = reg.registerInstance(SALT_A, anchorB);
        assertTrue(got != A);
        assertEq(reg.ownerOf(A), ownerA);
        assertEq(reg.ownerOf(got), ownerB);
        // and ownerA can't register its own id twice
        vm.prank(ownerA);
        vm.expectRevert(InstanceRegistry.InstanceExists.selector);
        reg.registerInstance(SALT_A, anchorB);
    }

    function test_RevertWhen_ControllerKeyIsOwnerOrAnchorKey() public {
        vm.startPrank(ownerA);
        vm.expectRevert(InstanceRegistry.KeyInUse.selector);
        reg.registerDid(A, DID1, ownerA);
        vm.expectRevert(InstanceRegistry.KeyInUse.selector);
        reg.registerDid(A, DID1, anchorA);
        reg.transferInstanceOwnership(A, ownerB);
        vm.expectRevert(InstanceRegistry.KeyInUse.selector); // nor the proposed owner
        reg.registerDid(A, DID1, ownerB);
        reg.registerDid(A, DID1, ctrl1);
        vm.stopPrank();
        assertEq(reg.didController(DID1), ctrl1);
    }
}
