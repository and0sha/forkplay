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

    struct LocalConfig {
        uint256 deployerPrivateKey;
        address deployer;
        address oracleSigner;
        address registrarSigner;
        address extraRegistrar;
        address extraArbitrator;
        address extraLocker;
        address extraSlasher;
        address extraResolver;
        address governanceTimelock;
        address protocolTreasury;
        uint16 protocolFeeBps;
        uint256 challengeWindow;
        uint256 arbitrationTimelock;
    }

    struct LocalDeployed {
        MockUSDC usdc;
        RevenueSplitDAG splitDag;
        PatronageVault patronageVault;
        BountyEscrow bountyEscrow;
        ListingAndCurationStake stakeContract;
    }

    function _loadConfig() internal view returns (LocalConfig memory cfg) {
        cfg.deployerPrivateKey = vm.envOr("DEPLOYER_PRIVATE_KEY", DEFAULT_ANVIL_PK);
        cfg.deployer = vm.addr(cfg.deployerPrivateKey);
        cfg.oracleSigner = vm.envOr("ORACLE_SIGNER_ADDRESS", cfg.deployer);
        cfg.registrarSigner = vm.envOr("REGISTRAR_SIGNER_ADDRESS", cfg.oracleSigner);
        cfg.extraRegistrar = vm.envOr("REGISTRAR_ADDRESS", address(0));
        cfg.extraArbitrator = vm.envOr("ARBITRATOR_ADDRESS", address(0));
        cfg.extraLocker = vm.envOr("LOCKER_ADDRESS", address(0));
        cfg.extraSlasher = vm.envOr("SLASHER_ADDRESS", address(0));
        cfg.extraResolver = vm.envOr("RESOLVER_ADDRESS", address(0));
        cfg.governanceTimelock = vm.envOr("GOVERNANCE_TIMELOCK_ADDRESS", address(0));
        cfg.protocolTreasury = vm.envOr("PROTOCOL_TREASURY_ADDRESS", cfg.deployer);
        cfg.protocolFeeBps = uint16(vm.envOr("PROTOCOL_FEE_BPS", uint256(0)));
        cfg.challengeWindow = vm.envOr("BOUNTY_CHALLENGE_WINDOW_SECONDS", uint256(48 hours));
        cfg.arbitrationTimelock = vm.envOr("ARBITRATION_TIMELOCK_SECONDS", uint256(0));
    }

    function _configure(LocalConfig memory cfg, LocalDeployed memory dep) internal {
        dep.splitDag.setStakeContract(address(dep.stakeContract));
        dep.splitDag.setAllowedToken(address(dep.usdc), true);
        dep.splitDag.setAuthorizedRouter(address(dep.patronageVault), true);
        dep.splitDag.setRegistrar(cfg.deployer, true);
        dep.splitDag.setArbitrator(cfg.deployer, true);
        dep.splitDag.setRegistrarSigner(cfg.registrarSigner);
        if (cfg.extraRegistrar != address(0) && cfg.extraRegistrar != cfg.deployer) {
            dep.splitDag.setRegistrar(cfg.extraRegistrar, true);
        }
        if (cfg.extraArbitrator != address(0) && cfg.extraArbitrator != cfg.deployer) {
            dep.splitDag.setArbitrator(cfg.extraArbitrator, true);
        }
        if (cfg.arbitrationTimelock > 0) {
            dep.splitDag.setArbitrationTimelock(cfg.arbitrationTimelock);
        }

        dep.patronageVault.setQuoteSigner(cfg.oracleSigner);

        dep.stakeContract.setAuthorizedLocker(cfg.deployer, true);
        dep.stakeContract.setAuthorizedSlasher(cfg.deployer, true);
        dep.stakeContract.setSplitDag(address(dep.splitDag));
        if (cfg.extraLocker != address(0) && cfg.extraLocker != cfg.deployer) {
            dep.stakeContract.setAuthorizedLocker(cfg.extraLocker, true);
        }
        if (cfg.extraSlasher != address(0) && cfg.extraSlasher != cfg.deployer) {
            dep.stakeContract.setAuthorizedSlasher(cfg.extraSlasher, true);
        }
        dep.stakeContract.setProtocolTreasury(cfg.protocolTreasury);

        dep.bountyEscrow.setAuthorizedResolver(cfg.deployer, true);
        if (cfg.extraResolver != address(0) && cfg.extraResolver != cfg.deployer) {
            dep.bountyEscrow.setAuthorizedResolver(cfg.extraResolver, true);
        }
        if (cfg.challengeWindow != 48 hours) {
            dep.bountyEscrow.setChallengeWindow(cfg.challengeWindow);
        }
    }

    function _mintFaucetAndTransfer(LocalConfig memory cfg, LocalDeployed memory dep) internal {
        address[6] memory anvilAccounts = [
            0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266,
            0x70997970C51812dc3A010C7d01b50e0d17dc79C8,
            0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC,
            0x90F79bf6EB2c4f870365E785982E1f101E93b906,
            0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65,
            0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc
        ];
        for (uint256 i = 0; i < anvilAccounts.length; ++i) {
            dep.usdc.mint(anvilAccounts[i], FAUCET_MINT_AMOUNT);
        }

        if (cfg.governanceTimelock != address(0)) {
            dep.splitDag.transferOwnership(cfg.governanceTimelock);
            dep.patronageVault.transferOwnership(cfg.governanceTimelock);
            dep.bountyEscrow.transferOwnership(cfg.governanceTimelock);
            dep.stakeContract.transferOwnership(cfg.governanceTimelock);
        }
    }

    function _logDeployment(LocalConfig memory cfg, LocalDeployed memory dep) internal pure {
        console2.log("Deployer:", cfg.deployer);
        console2.log("OracleSigner:", cfg.oracleSigner);
        console2.log("RegistrarSigner:", cfg.registrarSigner);
        console2.log("ProtocolTreasury:", cfg.protocolTreasury);
        console2.log("MockUSDC:", address(dep.usdc));
        console2.log("RevenueSplitDAG:", address(dep.splitDag));
        console2.log("PatronageVault:", address(dep.patronageVault));
        console2.log("BountyEscrow:", address(dep.bountyEscrow));
        console2.log("ListingAndCurationStake:", address(dep.stakeContract));
    }

    function run() external {
        LocalConfig memory cfg = _loadConfig();

        vm.startBroadcast(cfg.deployerPrivateKey);

        LocalDeployed memory dep;
        dep.usdc = new MockUSDC();
        dep.splitDag = new RevenueSplitDAG();
        dep.patronageVault = new PatronageVault(
            address(dep.usdc),
            address(dep.splitDag),
            cfg.protocolTreasury,
            cfg.protocolFeeBps
        );
        dep.bountyEscrow = new BountyEscrow(address(dep.usdc), cfg.oracleSigner);
        dep.stakeContract = new ListingAndCurationStake(address(dep.usdc));

        _configure(cfg, dep);
        _mintFaucetAndTransfer(cfg, dep);

        vm.stopBroadcast();

        _logDeployment(cfg, dep);
    }
}
