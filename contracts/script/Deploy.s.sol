// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {Script, console} from "forge-std/Script.sol";
import {InstanceRegistry} from "../src/InstanceRegistry.sol";
import {AuditAnchor} from "../src/AuditAnchor.sol";

/// @notice Deploy InstanceRegistry and AuditAnchor (FM-4) to an allow-listed testnet (FM-5). Testnets only:
///         fails closed on any other chain id. The key comes from the env var FM_DEPLOYER_KEY, never from a file
///         or the command line (CLAUDE.md, Secrets).
contract Deploy is Script {
    error NotAllowedChain(uint256 chainId);
    error WrongDeployer(address expected);

    function allowedChain(uint256 id) public pure returns (bool) {
        // Anvil, Sepolia, OP Sepolia, local OP devnet L2 (devnet/env.sh), Arbitrum Sepolia (FM-51), Avalanche Fuji
        // (FM-52). Keep in step with scripts/check_networks.py.
        return id == 31337 || id == 11155111 || id == 11155420 || id == 2151908 || id == 421614 || id == 43113;
    }

    function run() external returns (InstanceRegistry registry, AuditAnchor anchor) {
        if (!allowedChain(block.chainid)) revert NotAllowedChain(block.chainid);
        uint256 key = vm.envUint("FM_DEPLOYER_KEY");
        // Optional pin (deploy/testnet.sh): the key must belong to the expected public deployer address.
        address expected = vm.envOr("FM_DEPLOYER", address(0));
        if (expected != address(0) && vm.addr(key) != expected) revert WrongDeployer(expected);
        vm.startBroadcast(key);
        registry = new InstanceRegistry();
        anchor = new AuditAnchor(registry);
        vm.stopBroadcast();
        console.log("InstanceRegistry", address(registry));
        console.log("AuditAnchor", address(anchor));
    }
}

/// @notice Smoke test on a deployed pair (FM-5): register one SIMULATED instance and anchor one SIMULATED batch.
///         Only hashes go on-chain. Keys from FM_DEPLOYER_KEY (instance owner) and FM_ANCHOR_KEY (anchor key);
///         contract addresses from FM_REGISTRY and FM_AUDIT_ANCHOR.
contract Smoke is Script {
    function run() external {
        if (!(new Deploy()).allowedChain(block.chainid)) revert Deploy.NotAllowedChain(block.chainid);
        InstanceRegistry registry = InstanceRegistry(vm.envAddress("FM_REGISTRY"));
        AuditAnchor anchor = AuditAnchor(vm.envAddress("FM_AUDIT_ANCHOR"));
        uint256 ownerKey = vm.envUint("FM_DEPLOYER_KEY");
        uint256 anchorKey = vm.envUint("FM_ANCHOR_KEY");

        bytes32 salt = keccak256("SIMULATED / PROTOTYPE: firmamint devnet smoke instance");
        bytes32 batchId = keccak256("SIMULATED / PROTOTYPE: smoke batch 1");
        bytes32 root = keccak256("SIMULATED / PROTOTYPE: smoke root 1");

        vm.broadcast(ownerKey);
        bytes32 instanceId = registry.registerInstance(salt, vm.addr(anchorKey)); // id bound to the owner (FM-11)
        vm.broadcast(anchorKey);
        anchor.anchorBatch(instanceId, batchId, root, 1);
    }
}
