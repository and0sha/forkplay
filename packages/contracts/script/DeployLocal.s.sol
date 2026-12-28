// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {MockUSDC} from "../src/MockUSDC.sol";
import {RevenueSplitDAG} from "../src/RevenueSplitDAG.sol";
import {PatronageVault} from "../src/PatronageVault.sol";
import {BountyEscrow} from "../src/BountyEscrow.sol";
import {ListingAndCurationStake} from "../src/ListingAndCurationStake.sol";

contract DeployLocal is Script {
    uint256 internal constant DEFAULT_ANVIL_PK =
        0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80;

    uint256 internal constant FAUCET_MINT_AMOUNT = 100_000e6;

    function run() external {
        uint256 deployerPrivateKey = vm.envOr("DEPLOYER_PRIVATE_KEY", DEFAULT_ANVIL_PK);
        address deployer = vm.addr(deployerPrivateKey);
        address oracleSigner = vm.envOr("ORACLE_SIGNER_ADDRESS", deployer);
        address registrarSigner = vm.envOr("REGISTRAR_SIGNER_ADDRESS", oracleSigner);
        address extraRegistrar = vm.envOr("REGISTRAR_ADDRESS", address(0));
        address extraLocker = vm.envOr("LOCKER_ADDRESS", address(0));
        address governanceTimelock = vm.envOr("GOVERNANCE_TIMELOCK_ADDRESS", address(0));
        address protocolTreasury = vm.envOr("PROTOCOL_TREASURY_ADDRESS", deployer);
        uint256 protocolFeeBps = vm.envOr("PROTOCOL_FEE_BPS", uint256(0));
        uint256 challengeWindow = vm.envOr("BOUNTY_CHALLENGE_WINDOW_SECONDS", uint256(48 hours));
        uint256 arbitrationTimelock = vm.envOr("ARBITRATION_TIMELOCK_SECONDS", uint256(0));

        address[6] memory anvilAccounts = [
            0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266,
            0x70997970C51812dc3A010C7d01b50e0d17dc79C8,
            0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC,
            0x90F79bf6EB2c4f870365E785982E1f101E93b906,
            0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65,
            0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc
        ];

        vm.startBroadcast(deployerPrivateKey);

        MockUSDC usdc = new MockUSDC();
        RevenueSplitDAG splitDag = new RevenueSplitDAG();
        PatronageVault patronageVault = new PatronageVault(
            address(usdc),
            address(splitDag),
            protocolTreasury,
            uint16(protocolFeeBps)
        );
        BountyEscrow bountyEscrow = new BountyEscrow(address(usdc), oracleSigner);
        ListingAndCurationStake stakeContract = new ListingAndCurationStake(address(usdc));

        splitDag.setStakeContract(address(stakeContract));
        splitDag.setAllowedToken(address(usdc), true);
        splitDag.setAuthorizedRouter(address(patronageVault), true);
        splitDag.setRegistrar(deployer, true);
        splitDag.setRegistrarSigner(registrarSigner);
        if (extraRegistrar != address(0)) {
            splitDag.setRegistrar(extraRegistrar, true);
        }
        if (arbitrationTimelock > 0) {
            splitDag.setArbitrationTimelock(arbitrationTimelock);
        }

        stakeContract.setAuthorizedLocker(deployer, true);
        stakeContract.setSplitDag(address(splitDag));
        if (extraLocker != address(0)) {
            stakeContract.setAuthorizedLocker(extraLocker, true);
        }
        stakeContract.setProtocolTreasury(protocolTreasury);

        if (challengeWindow != 48 hours) {
            bountyEscrow.setChallengeWindow(challengeWindow);
        }

        for (uint256 i = 0; i < anvilAccounts.length; ++i) {
            usdc.mint(anvilAccounts[i], FAUCET_MINT_AMOUNT);
        }

        if (governanceTimelock != address(0)) {
            splitDag.transferOwnership(governanceTimelock);
            patronageVault.transferOwnership(governanceTimelock);
            bountyEscrow.transferOwnership(governanceTimelock);
            stakeContract.transferOwnership(governanceTimelock);
        }

        vm.stopBroadcast();

        console2.log("Deployer:", deployer);
        console2.log("OracleSigner:", oracleSigner);
        console2.log("RegistrarSigner:", registrarSigner);
        console2.log("ProtocolTreasury:", protocolTreasury);
        console2.log("MockUSDC:", address(usdc));
        console2.log("RevenueSplitDAG:", address(splitDag));
        console2.log("PatronageVault:", address(patronageVault));
        console2.log("BountyEscrow:", address(bountyEscrow));
        console2.log("ListingAndCurationStake:", address(stakeContract));
    }
}
