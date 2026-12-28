// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {RevenueSplitDAG} from "../src/RevenueSplitDAG.sol";
import {PatronageVault} from "../src/PatronageVault.sol";
import {BountyEscrow} from "../src/BountyEscrow.sol";
import {ListingAndCurationStake} from "../src/ListingAndCurationStake.sol";

contract Deploy is Script {
    function run() external {
        uint256 deployerPrivateKey = vm.envUint("DEPLOYER_PRIVATE_KEY");
        address deployer = vm.addr(deployerPrivateKey);
        address usdcAddress = vm.envAddress("USDC_ADDRESS");
        address oracleSigner = vm.envAddress("ORACLE_SIGNER_ADDRESS");
        address registrarSigner = vm.envOr("REGISTRAR_SIGNER_ADDRESS", oracleSigner);
        address protocolTreasury = vm.envAddress("PROTOCOL_TREASURY_ADDRESS");
        uint256 protocolFeeBps = vm.envOr("PROTOCOL_FEE_BPS", uint256(250));
        address governanceTimelock = vm.envOr("GOVERNANCE_TIMELOCK_ADDRESS", address(0));
        address lockerAddress = vm.envOr("LOCKER_ADDRESS", address(0));
        address registrarAddress = vm.envOr("REGISTRAR_ADDRESS", address(0));

        vm.startBroadcast(deployerPrivateKey);

        RevenueSplitDAG splitDag = new RevenueSplitDAG();
        PatronageVault patronageVault = new PatronageVault(
            usdcAddress,
            address(splitDag),
            protocolTreasury,
            uint16(protocolFeeBps)
        );
        BountyEscrow bountyEscrow = new BountyEscrow(usdcAddress, oracleSigner);
        ListingAndCurationStake stakeContract = new ListingAndCurationStake(usdcAddress);

        splitDag.setStakeContract(address(stakeContract));
        splitDag.setAllowedToken(usdcAddress, true);
        splitDag.setAuthorizedRouter(address(patronageVault), true);
        splitDag.setRegistrarSigner(registrarSigner);
        if (registrarAddress != address(0)) {
            splitDag.setRegistrar(registrarAddress, true);
        }
        splitDag.setArbitrationTimelock(48 hours);

        stakeContract.setProtocolTreasury(protocolTreasury);
        stakeContract.setSplitDag(address(splitDag));
        if (lockerAddress != address(0)) {
            stakeContract.setAuthorizedLocker(lockerAddress, true);
        }

        if (governanceTimelock != address(0)) {
            splitDag.transferOwnership(governanceTimelock);
            patronageVault.transferOwnership(governanceTimelock);
            bountyEscrow.transferOwnership(governanceTimelock);
            stakeContract.transferOwnership(governanceTimelock);
        }

        vm.stopBroadcast();

        console2.log("Deployer:", deployer);
        console2.log("USDC:", usdcAddress);
        console2.log("OracleSigner:", oracleSigner);
        console2.log("RegistrarSigner:", registrarSigner);
        console2.log("RegistrarAddress:", registrarAddress);
        console2.log("LockerAddress:", lockerAddress);
        console2.log("GovernanceTimelock:", governanceTimelock);
        console2.log("ProtocolTreasury:", protocolTreasury);
        console2.log("RevenueSplitDAG:", address(splitDag));
        console2.log("PatronageVault:", address(patronageVault));
        console2.log("BountyEscrow:", address(bountyEscrow));
        console2.log("ListingAndCurationStake:", address(stakeContract));
    }
}
