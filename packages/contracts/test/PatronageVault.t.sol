// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {MockUSDC} from "../src/MockUSDC.sol";
import {RevenueSplitDAG} from "../src/RevenueSplitDAG.sol";
import {PatronageVault} from "../src/PatronageVault.sol";
import {ListingAndCurationStake} from "../src/ListingAndCurationStake.sol";

contract VaultDAGHandler is Test {
    MockUSDC public immutable usdc;
    RevenueSplitDAG public immutable dag;
    PatronageVault public immutable vault;

    bytes32 public immutable projectA;
    bytes32 public immutable projectB;
    address public immutable creatorA;
    address public immutable creatorB;
    address public immutable treasury;

    uint256 public totalPaid;
    uint256 public totalWithdrawn;

    constructor(
        MockUSDC usdc_,
        RevenueSplitDAG dag_,
        PatronageVault vault_,
        bytes32 projectA_,
        bytes32 projectB_,
        address creatorA_,
        address creatorB_,
        address treasury_
    ) {
        usdc = usdc_;
        dag = dag_;
        vault = vault_;
        projectA = projectA_;
        projectB = projectB_;
        creatorA = creatorA_;
        creatorB = creatorB_;
        treasury = treasury_;
    }

    function subscribe(uint160 patronSeed, uint256 amountSeed, uint64 durationSeed) external {
        address patron = address(uint160(bound(patronSeed, 600, 610)));
        uint256 amount = bound(amountSeed, 1, 10_000e6);
        uint64 duration = uint64(bound(durationSeed, 1 days, 365 days));

        usdc.mint(patron, amount);
        vm.startPrank(patron);
        usdc.approve(address(vault), amount);
        vault.subscribe(projectB, 1, amount, duration, address(0), 0);
        vm.stopPrank();

        totalPaid += amount;
    }

    function donate(uint160 donorSeed, uint256 amountSeed) external {
        address donor = address(uint160(bound(donorSeed, 700, 710)));
        uint256 amount = bound(amountSeed, 1, 10_000e6);

        usdc.mint(donor, amount);
        vm.startPrank(donor);
        usdc.approve(address(vault), amount);
        vault.donate(projectB, amount, address(0), 0);
        vm.stopPrank();

        totalPaid += amount;
    }

    function withdrawCreators(bool withdrawA) external {
        address target = withdrawA ? creatorA : creatorB;
        uint256 bal = dag.claimable(target, address(usdc));
        if (bal == 0) return;

        vm.prank(target);
        dag.withdraw(address(usdc));
        totalWithdrawn += bal;
    }
}

contract PatronageVaultTest is Test {
    MockUSDC internal usdc;
    RevenueSplitDAG internal dag;
    PatronageVault internal vault;
    ListingAndCurationStake internal stakeContract;

    address internal creatorA = makeAddr("creatorA");
    address internal creatorB = makeAddr("creatorB");
    address internal curator = makeAddr("curator");
    address internal patron = makeAddr("patron");
    address internal treasury = makeAddr("treasury");

    bytes32 internal constant GAME_A = keccak256("iron-hollow");
    bytes32 internal constant FORK_B = keccak256("iron-hollow-coop");

    function setUp() public {
        usdc = new MockUSDC();
        dag = new RevenueSplitDAG();
        vault = new PatronageVault(address(usdc), address(dag), treasury, 0);
        stakeContract = new ListingAndCurationStake(address(usdc));

        dag.setAllowedToken(address(usdc), true);
        dag.setAuthorizedRouter(address(vault), true);
        dag.setStakeContract(address(stakeContract));

        dag.registerProject(GAME_A, creatorA, bytes32(0), 0, 1500);
        dag.registerProject(FORK_B, creatorB, GAME_A, 3750, 1500);

        usdc.mint(patron, 1_000e6);
        usdc.mint(curator, 100e6);

        vm.startPrank(curator);
        usdc.approve(address(stakeContract), 10e6);
        stakeContract.stakeCuration(FORK_B, keccak256("cur-list"), 10e6);
        vm.stopPrank();
    }

    function test_SubscribeExtendsExpiryAndRoutesSplits() public {
        uint64 duration = 30 days;
        uint256 startTs = 1_700_000_000;
        vm.warp(startTs);

        vm.startPrank(patron);
        usdc.approve(address(vault), 100e6);
        vault.subscribe(FORK_B, 1, 20e6, duration, curator, 200);
        assertEq(vault.subscriptionExpiry(FORK_B, patron), uint64(startTs) + duration);
        assertEq(vault.subscriptionTier(FORK_B, patron), 1);
        assertEq(vault.totalFundedUsdc(FORK_B), 20e6);

        // Renew before expiry extends from previous expiry
        vm.warp(startTs + 10 days);
        vault.subscribe(FORK_B, 1, 20e6, duration, curator, 200);
        assertEq(vault.subscriptionExpiry(FORK_B, patron), uint64(startTs) + 2 * duration);
        assertEq(vault.totalFundedUsdc(FORK_B), 40e6);

        // Renew after expiry resets base to block.timestamp
        uint256 expiredTs = startTs + 90 days;
        vm.warp(expiredTs);
        vault.subscribe(FORK_B, 2, 10e6, duration, address(0), 0);
        assertEq(vault.subscriptionExpiry(FORK_B, patron), uint64(expiredTs) + duration);
        assertEq(vault.subscriptionTier(FORK_B, patron), 2);
        assertEq(vault.totalFundedUsdc(FORK_B), 50e6);
        vm.stopPrank();

        uint256 expectedCurator = 800_000;
        uint256 expectedB = ((39_200_000 * 6250) / 10_000) + ((10_000_000 * 6250) / 10_000);
        uint256 expectedA = ((39_200_000 * 3750) / 10_000) + ((10_000_000 * 3750) / 10_000);

        assertEq(dag.claimable(curator, address(usdc)), expectedCurator);
        assertEq(dag.claimable(creatorB, address(usdc)), expectedB);
        assertEq(dag.claimable(creatorA, address(usdc)), expectedA);
        assertEq(usdc.balanceOf(address(vault)), 0);
    }

    function test_DonateWithProtocolFeeRoutesTreasuryAndSplits() public {
        vault.setProtocolFee(treasury, 250); // 2.5%

        vm.startPrank(patron);
        usdc.approve(address(vault), 100e6);
        vault.donate(FORK_B, 100e6, curator, 100);
        vm.stopPrank();

        // 2.5% fee = 2.5e6 to treasury, net = 97.5e6 to splitDag
        assertEq(usdc.balanceOf(treasury), 2_500_000);
        assertEq(vault.totalFundedUsdc(FORK_B), 100e6);

        uint256 curatorShare = (97_500_000 * 100) / 10_000; // 975_000
        uint256 afterCurator = 97_500_000 - curatorShare; // 96_525_000
        uint256 expectedA = (afterCurator * 3750) / 10_000;
        uint256 expectedB = afterCurator - expectedA;

        assertEq(dag.claimable(curator, address(usdc)), curatorShare);
        assertEq(dag.claimable(creatorB, address(usdc)), expectedB);
        assertEq(dag.claimable(creatorA, address(usdc)), expectedA);
    }

    function test_RevertsOnInvalidInputsAndMaxDurationAndSelfReferral() public {
        vm.expectRevert(abi.encodeWithSelector(PatronageVault.ProtocolFeeTooHigh.selector, 501));
        vault.setProtocolFee(treasury, 501);

        vm.startPrank(patron);
        usdc.approve(address(vault), 50e6);

        vm.expectRevert(PatronageVault.ZeroAmount.selector);
        vault.subscribe(FORK_B, 1, 0, 30 days, address(0), 0);

        vm.expectRevert(PatronageVault.InvalidDuration.selector);
        vault.subscribe(FORK_B, 1, 10e6, 0, address(0), 0);

        // > 3650 days (and uint64 overflow vector) rejected
        vm.expectRevert(PatronageVault.InvalidDuration.selector);
        vault.subscribe(FORK_B, 1, 1, type(uint64).max, address(0), 0);

        vm.expectRevert(PatronageVault.InvalidDuration.selector);
        vault.subscribe(FORK_B, 1, 10e6, 3650 days + 1, address(0), 0);

        vm.expectRevert(PatronageVault.SelfReferralNotAllowed.selector);
        vault.subscribe(FORK_B, 1, 10e6, 30 days, patron, 100);

        vm.expectRevert(PatronageVault.SelfReferralNotAllowed.selector);
        vault.donate(FORK_B, 10e6, patron, 100);

        vm.expectRevert(PatronageVault.ZeroAmount.selector);
        vault.donate(FORK_B, 0, address(0), 0);

        vm.expectRevert(
            abi.encodeWithSelector(RevenueSplitDAG.CuratorBpsTooHigh.selector, 201)
        );
        vault.donate(FORK_B, 10e6, curator, 201);
        vm.stopPrank();
    }
}

contract PatronageVaultDAGInvariantTest is Test {
    MockUSDC internal usdc;
    RevenueSplitDAG internal dag;
    PatronageVault internal vault;
    VaultDAGHandler internal handler;

    address internal creatorA = makeAddr("invCreatorA");
    address internal creatorB = makeAddr("invCreatorB");
    address internal treasury = makeAddr("invTreasury");

    bytes32 internal constant GAME_A = keccak256("inv-a");
    bytes32 internal constant FORK_B = keccak256("inv-b");

    function setUp() public {
        usdc = new MockUSDC();
        dag = new RevenueSplitDAG();
        vault = new PatronageVault(address(usdc), address(dag), treasury, 250);

        dag.setAllowedToken(address(usdc), true);
        dag.setAuthorizedRouter(address(vault), true);
        dag.registerProject(GAME_A, creatorA, bytes32(0), 0, 1500);
        dag.registerProject(FORK_B, creatorB, GAME_A, 3750, 1500);

        handler = new VaultDAGHandler(
            usdc,
            dag,
            vault,
            GAME_A,
            FORK_B,
            creatorA,
            creatorB,
            treasury
        );
        targetContract(address(handler));
    }

    function invariant_ZeroStuckFundsAcrossVaultAndDAG() public view {
        assertEq(usdc.balanceOf(address(vault)), 0);
        uint256 dagBalance = usdc.balanceOf(address(dag));
        uint256 treasuryBalance = usdc.balanceOf(treasury);
        assertEq(
            dag.claimable(creatorA, address(usdc)) + dag.claimable(creatorB, address(usdc)),
            dagBalance
        );
        assertEq(dagBalance + treasuryBalance + handler.totalWithdrawn(), handler.totalPaid());
    }
}
