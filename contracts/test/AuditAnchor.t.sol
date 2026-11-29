// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {InstanceRegistry} from "../src/InstanceRegistry.sol";
import {AuditAnchor} from "../src/AuditAnchor.sol";

/// SIMULATED / PROTOTYPE test data: made-up instances and trace leaves.
contract AuditAnchorTest is Test {
    InstanceRegistry internal reg;
    AuditAnchor internal anchor;

    address internal ownerA = makeAddr("SIMULATED owner A");
    address internal ownerB = makeAddr("SIMULATED owner B");
    address internal anchorA = makeAddr("SIMULATED anchor A");
    address internal anchorB = makeAddr("SIMULATED anchor B");
    address internal stranger = makeAddr("SIMULATED stranger");

    bytes32 internal constant SALT_A = keccak256("SIMULATED instance A");
    bytes32 internal A;
    bytes32 internal constant SALT_B = keccak256("SIMULATED instance B");
    bytes32 internal B;
    bytes32 internal constant BATCH1 = keccak256("SIMULATED batch 1");
    bytes32 internal constant BATCH2 = keccak256("SIMULATED batch 2");

    // Cross-check vector from theos-is/src/merkle.ts (FM-3): leaves are
    // sha256(0x00 || "SIMULATED / PROTOTYPE trace <i>") for i = 0, 1, 2 (odd count: the last node moves up).
    bytes32 internal constant TS_ROOT = 0xf673d81cf0293491b11d1ddce65817b1407c357f4d665169538e851756c6259a;
    bytes32 internal constant TS_NODE01 = 0x0745363c5ad63db2031433bf219bf62c027dcc9d62c1092fcb5b8cfbeeadacca;

    bytes32[] internal leaves;

    function setUp() public {
        reg = new InstanceRegistry();
        anchor = new AuditAnchor(reg);
        vm.prank(ownerA);
        A = reg.registerInstance(SALT_A, anchorA);
        vm.prank(ownerB);
        B = reg.registerInstance(SALT_B, anchorB);
        for (uint256 i = 0; i < 3; i++) {
            leaves.push(sha256(abi.encodePacked(bytes1(0x00), "SIMULATED / PROTOTYPE trace ", vm.toString(i))));
        }
    }

    function _post(bytes32 root, uint32 count) internal {
        vm.prank(anchorA);
        anchor.anchorBatch(A, BATCH1, root, count);
    }

    // ---- happy paths -----------------------------------------------------------------------------------------

    function test_AnchorBatch() public {
        vm.expectEmit(true, true, true, true, address(anchor));
        emit AuditAnchor.BatchAnchored(A, BATCH1, TS_ROOT, 3, anchorA);
        _post(TS_ROOT, 3);
        AuditAnchor.Anchor memory a = anchor.getAnchor(A, BATCH1);
        assertEq(a.root, TS_ROOT);
        assertEq(a.count, 3);
        assertEq(a.blockNumber, block.number);
    }

    function test_MerkleMatchesTheosIs() public view {
        bytes32 n01 = anchor.hashPair(leaves[0], leaves[1]);
        assertEq(n01, TS_NODE01);
        assertEq(anchor.hashPair(leaves[1], leaves[0]), n01); // sorted pairs
        assertEq(anchor.hashPair(n01, leaves[2]), TS_ROOT);
    }

    function test_MerkleProofOfSampleTraceVerifies() public {
        _post(TS_ROOT, 3);
        bytes32[] memory p0 = new bytes32[](2);
        p0[0] = leaves[1];
        p0[1] = leaves[2];
        bytes32[] memory p1 = new bytes32[](2);
        p1[0] = leaves[0];
        p1[1] = leaves[2];
        bytes32[] memory p2 = new bytes32[](1);
        p2[0] = TS_NODE01;
        assertTrue(anchor.verifyTrace(A, BATCH1, leaves[0], 0, p0));
        assertTrue(anchor.verifyTrace(A, BATCH1, leaves[1], 1, p1));
        assertTrue(anchor.verifyTrace(A, BATCH1, leaves[2], 2, p2));
    }

    function test_SingleLeafIsItsOwnRoot() public {
        _post(leaves[0], 1);
        assertTrue(anchor.verifyTrace(A, BATCH1, leaves[0], 0, new bytes32[](0)));
    }

    function test_EachInstanceAnchorsItsOwnBatches() public {
        _post(TS_ROOT, 3);
        vm.prank(anchorB);
        anchor.anchorBatch(B, BATCH1, leaves[0], 1); // same batch id, other instance: separate
        assertEq(anchor.getAnchor(B, BATCH1).root, leaves[0]);
        assertEq(anchor.getAnchor(A, BATCH1).root, TS_ROOT);
    }

    function test_PauseAndUnpause() public {
        anchor.pause();
        assertTrue(anchor.paused());
        anchor.unpause();
        _post(TS_ROOT, 3);
    }

    // ---- unhappy paths ---------------------------------------------------------------------------------------

    function test_VerifyFailsOnBadProofIndexOrBatch() public {
        _post(TS_ROOT, 3);
        bytes32[] memory p0 = new bytes32[](2);
        p0[0] = leaves[1];
        p0[1] = leaves[2];
        bytes32 tampered = sha256(abi.encodePacked(bytes1(0x00), "SIMULATED / PROTOTYPE trace 0 (edited)"));
        assertFalse(anchor.verifyTrace(A, BATCH1, tampered, 0, p0));
        assertFalse(anchor.verifyTrace(A, BATCH1, leaves[0], 3, p0)); // index >= count
        assertFalse(anchor.verifyTrace(A, BATCH2, leaves[0], 0, p0)); // no such batch
        assertFalse(anchor.verifyTrace(B, BATCH1, leaves[0], 0, p0)); // other instance
    }

    function test_RevertWhen_NotTheAnchorKey() public {
        vm.prank(stranger);
        vm.expectRevert(AuditAnchor.NotAnchorKey.selector);
        anchor.anchorBatch(A, BATCH1, TS_ROOT, 3);
        vm.prank(ownerA); // admin key separate: the owner can't anchor
        vm.expectRevert(AuditAnchor.NotAnchorKey.selector);
        anchor.anchorBatch(A, BATCH1, TS_ROOT, 3);
        vm.prank(anchorB); // B's anchor key can't anchor for A
        vm.expectRevert(AuditAnchor.NotAnchorKey.selector);
        anchor.anchorBatch(A, BATCH1, TS_ROOT, 3);
    }

    function test_RevertWhen_UnknownInstance() public {
        vm.prank(stranger);
        vm.expectRevert(AuditAnchor.NotAnchorKey.selector);
        anchor.anchorBatch(keccak256("SIMULATED unknown"), BATCH1, TS_ROOT, 3);
    }

    function test_RevertWhen_RevokedKeyAnchors() public {
        vm.prank(ownerA);
        reg.revokeKey(A, anchorA);
        vm.prank(anchorA);
        vm.expectRevert(AuditAnchor.AnchorKeyRevoked.selector);
        anchor.anchorBatch(A, BATCH1, TS_ROOT, 3);
    }

    function test_RevertWhen_Paused() public {
        anchor.pause();
        vm.prank(anchorA);
        vm.expectRevert(AuditAnchor.IsPaused.selector);
        anchor.anchorBatch(A, BATCH1, TS_ROOT, 3);
    }

    function test_RevertWhen_NonOwnerPauses() public {
        vm.startPrank(ownerA); // an instance owner is not the AuditAnchor owner
        vm.expectRevert(AuditAnchor.NotOwner.selector);
        anchor.pause();
        vm.expectRevert(AuditAnchor.NotOwner.selector);
        anchor.transferOwnership(ownerA);
        vm.stopPrank();
        vm.expectRevert(AuditAnchor.NotPaused.selector);
        anchor.unpause();
    }

    function test_RevertWhen_BatchExistsOrZero() public {
        _post(TS_ROOT, 3);
        vm.startPrank(anchorA);
        vm.expectRevert(AuditAnchor.BatchExists.selector); // anchors are write-once
        anchor.anchorBatch(A, BATCH1, leaves[0], 1);
        vm.expectRevert(AuditAnchor.ZeroValue.selector);
        anchor.anchorBatch(A, BATCH2, bytes32(0), 1);
        vm.expectRevert(AuditAnchor.ZeroValue.selector);
        anchor.anchorBatch(A, BATCH2, TS_ROOT, 0);
        vm.stopPrank();
    }

    function test_TransferOwnership() public {
        address newOwner = makeAddr("SIMULATED anchor owner 2");
        vm.expectEmit(true, true, false, false, address(anchor));
        emit AuditAnchor.OwnershipTransferStarted(address(this), newOwner);
        anchor.transferOwnership(newOwner);
        assertEq(anchor.owner(), address(this)); // nothing moves before accept
        assertEq(anchor.pendingOwner(), newOwner);

        vm.prank(stranger);
        vm.expectRevert(AuditAnchor.NotPendingOwner.selector);
        anchor.acceptOwnership();

        vm.expectEmit(true, true, false, false, address(anchor));
        emit AuditAnchor.OwnershipTransferred(address(this), newOwner);
        vm.prank(newOwner);
        anchor.acceptOwnership();
        assertEq(anchor.owner(), newOwner);
        assertEq(anchor.pendingOwner(), address(0));
        vm.expectRevert(AuditAnchor.NotOwner.selector);
        anchor.pause();
        vm.prank(newOwner);
        anchor.pause();
    }

    function test_TransferOwnershipCancel() public {
        anchor.transferOwnership(ownerA);
        anchor.transferOwnership(address(0)); // cancel
        vm.prank(ownerA);
        vm.expectRevert(AuditAnchor.NotPendingOwner.selector);
        anchor.acceptOwnership();
        vm.prank(address(0));
        vm.expectRevert(AuditAnchor.NotPendingOwner.selector);
        anchor.acceptOwnership();
        assertEq(anchor.owner(), address(this));
    }

    function test_RotatedAnchorKeyAnchors() public {
        address anchorA2 = makeAddr("SIMULATED anchor A2");
        vm.startPrank(ownerA);
        reg.revokeKey(A, anchorA);
        reg.setAnchorKey(A, anchorA2);
        vm.stopPrank();
        vm.prank(anchorA); // old key still refused
        vm.expectRevert(AuditAnchor.NotAnchorKey.selector);
        anchor.anchorBatch(A, BATCH1, TS_ROOT, 3);
        vm.prank(anchorA2);
        anchor.anchorBatch(A, BATCH1, TS_ROOT, 3);
        assertEq(anchor.getAnchor(A, BATCH1).root, TS_ROOT);
    }
}
