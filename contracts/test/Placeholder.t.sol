// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {Placeholder} from "../src/Placeholder.sol";

contract PlaceholderTest is Test {
    Placeholder internal p;

    function setUp() public {
        p = new Placeholder();
    }

    function test_PingStoresHashAndEmits() public {
        bytes32 h = keccak256("SIMULATED / PROTOTYPE");
        vm.expectEmit(true, true, false, false, address(p));
        emit Placeholder.Pinged(address(this), h);
        p.ping(h);
        assertEq(p.lastHash(), h);
    }

    function test_RunsOnAnvilChainId() public view {
        assertEq(block.chainid, 31337);
    }
}
