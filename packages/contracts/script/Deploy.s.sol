// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {RevenueSplitDAG} from "../src/RevenueSplitDAG.sol";
import {PatronageVault} from "../src/PatronageVault.sol";
import {BountyEscrow} from "../src/BountyEscrow.sol";
import {ListingAndCurationStake} from "../src/ListingAndCurationStake.sol";

contract Deploy is Script {
    error GovernanceTimelockRequired();

    struct DeployConfig {
        uint256 deployerPrivateKey;
        address deployer;
        address usdcAddress;
        address oracleSigner;
        address registrarSigner;
        address protocolTreasury;
        uint16 protocolFeeBps;
        address governanceTimelock;
        address lockerAddress;
        address registrarAddress;
        address arbitratorAddress;
        address slasherAddress;
        address resolverAddress;
    }

    struct DeployedContracts {
        RevenueSplitDAG splitDag;
        PatronageVault patronageVault;
        BountyEscrow bountyEscrow;
        ListingAndCurationStake stakeContract;
    }

    function _loadConfig() internal view returns (DeployConfig memory cfg) {
        cfg.deployerPrivateKey = vm.envUint("DEPLOYER_PRIVATE_KEY");
        cfg.deployer = vm.addr(cfg.deployerPrivateKey);
        cfg.usdcAddress = vm.envAddress("USDC_ADDRESS");
        cfg.oracleSigner = vm.envAddress("ORACLE_SIGNER_ADDRESS");
        cfg.registrarSigner = vm.envOr("REGISTRAR_SIGNER_ADDRESS", cfg.oracleSigner);
        cfg.protocolTreasury = vm.envAddress("PROTOCOL_TREASURY_ADDRESS");
        cfg.protocolFeeBps = uint16(vm.envOr("PROTOCOL_FEE_BPS", uint256(250)));
        cfg.governanceTimelock = vm.envAddress("GOVERNANCE_TIMELOCK_ADDRESS");
        if (cfg.governanceTimelock == address(0)) revert GovernanceTimelockRequired();
        cfg.lockerAddress = vm.envOr("LOCKER_ADDRESS", address(0));
        cfg.registrarAddress = vm.envOr("REGISTRAR_ADDRESS", address(0));
        cfg.arbitratorAddress = vm.envOr("ARBITRATOR_ADDRESS", address(0));
        cfg.slasherAddress = vm.envOr("SLASHER_ADDRESS", address(0));
        cfg.resolverAddress = vm.envOr("RESOLVER_ADDRESS", address(0));
    }

    function _configureAndTransfer(DeployConfig memory cfg, DeployedContracts memory dep) internal {
        dep.splitDag.setStakeContract(address(dep.stakeContract));
        dep.splitDag.setAllowedToken(cfg.usdcAddress, true);
        dep.splitDag.setAuthorizedRouter(address(dep.patronageVault), true);
        dep.splitDag.setRegistrarSigner(cfg.registrarSigner);
        if (cfg.registrarAddress != address(0)) {
            dep.splitDag.setRegistrar(cfg.registrarAddress, true);
        }
        if (cfg.arbitratorAddress != address(0)) {
            dep.splitDag.setArbitrator(cfg.arbitratorAddress, true);
        }
        dep.splitDag.setArbitrationTimelock(48 hours);

        dep.patronageVault.setQuoteSigner(cfg.oracleSigner);

        dep.stakeContract.setProtocolTreasury(cfg.protocolTreasury);
        dep.stakeContract.setSplitDag(address(dep.splitDag));
        if (cfg.lockerAddress != address(0)) {
            dep.stakeContract.setAuthorizedLocker(cfg.lockerAddress, true);
        }
        if (cfg.slasherAddress != address(0)) {
            dep.stakeContract.setAuthorizedSlasher(cfg.slasherAddress, true);
        }

        if (cfg.resolverAddress != address(0)) {
            dep.bountyEscrow.setAuthorizedResolver(cfg.resolverAddress, true);
        }

        dep.splitDag.transferOwnership(cfg.governanceTimelock);
        dep.patronageVault.transferOwnership(cfg.governanceTimelock);
        dep.bountyEscrow.transferOwnership(cfg.governanceTimelock);
        dep.stakeContract.transferOwnership(cfg.governanceTimelock);
    }

    function _logDeployment(DeployConfig memory cfg, DeployedContracts memory dep) internal pure {
        console2.log("Deployer:", cfg.deployer);
        console2.log("USDC:", cfg.usdcAddress);
        console2.log("OracleSigner:", cfg.oracleSigner);
        console2.log("RegistrarSigner:", cfg.registrarSigner);
        console2.log("RegistrarAddress:", cfg.registrarAddress);
        console2.log("ArbitratorAddress:", cfg.arbitratorAddress);
        console2.log("LockerAddress:", cfg.lockerAddress);
        console2.log("SlasherAddress:", cfg.slasherAddress);
        console2.log("ResolverAddress:", cfg.resolverAddress);
        console2.log("GovernanceTimelock:", cfg.governanceTimelock);
        console2.log("ProtocolTreasury:", cfg.protocolTreasury);
        console2.log("RevenueSplitDAG:", address(dep.splitDag));
        console2.log("PatronageVault:", address(dep.patronageVault));
        console2.log("BountyEscrow:", address(dep.bountyEscrow));
        console2.log("ListingAndCurationStake:", address(dep.stakeContract));
    }

    function run() external {
        DeployConfig memory cfg = _loadConfig();

        vm.startBroadcast(cfg.deployerPrivateKey);

        DeployedContracts memory dep;
        dep.splitDag = new RevenueSplitDAG();
        dep.patronageVault = new PatronageVault(
            cfg.usdcAddress,
            address(dep.splitDag),
            cfg.protocolTreasury,
            cfg.protocolFeeBps
        );
        dep.bountyEscrow = new BountyEscrow(cfg.usdcAddress, cfg.oracleSigner);
        dep.stakeContract = new ListingAndCurationStake(cfg.usdcAddress);

        _configureAndTransfer(cfg, dep);

        vm.stopBroadcast();

        _logDeployment(cfg, dep);
    }
}
