// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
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
    uint256 public immutable quotePk;

    uint256 public totalPaid;
    uint256 public totalWithdrawn;
    uint256 public nextNonce = 1;

    constructor(
        MockUSDC usdc_,
        RevenueSplitDAG dag_,
        PatronageVault vault_,
        bytes32 projectA_,
        bytes32 projectB_,
        address creatorA_,
        address creatorB_,
        address treasury_,
        uint256 quotePk_
    ) {
        usdc = usdc_;
        dag = dag_;
        vault = vault_;
        projectA = projectA_;
        projectB = projectB_;
        creatorA = creatorA_;
        creatorB = creatorB_;
        treasury = treasury_;
        quotePk = quotePk_;
    }

    function subscribe(uint160 patronSeed, uint256 amountSeed, uint64 durationSeed) external {
        address patron = address(uint160(bound(patronSeed, 600, 610)));
        uint256 amount = bound(amountSeed, vault.MIN_SUBSCRIPTION_AMOUNT(), 10_000e6);
        uint64 duration = uint64(bound(durationSeed, 1 days, 365 days));
        uint256 nonce = nextNonce++;
        uint256 sigExpiry = block.timestamp + 1 hours;

        bytes32 structHash = keccak256(
            abi.encode(
                vault.TIER_QUOTE_TYPEHASH(),
                projectB,
                uint256(1),
                vault.MIN_SUBSCRIPTION_AMOUNT(),
                duration,
                sigExpiry,
                nonce
            )
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", vault.domainSeparator(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(quotePk, digest);
        bytes memory sig = abi.encodePacked(r, s, v);

        usdc.mint(patron, amount);
        vm.startPrank(patron);
        usdc.approve(address(vault), amount);
        vault.subscribeWithSig(
            projectB,
            1,
            amount,
            vault.MIN_SUBSCRIPTION_AMOUNT(),
            duration,
            address(0),
            0,
            sigExpiry,
            nonce,
            sig
        );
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

    uint256 internal quotePk = 0xCAFE;
    address internal quoteSigner;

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

        quoteSigner = vm.addr(quotePk);
        vault.setQuoteSigner(quoteSigner);

        vm.startPrank(creatorB);
        vault.setTierConfig(FORK_B, 1, 10e6, 30 days, true);
        vault.setTierConfig(FORK_B, 2, 10e6, 30 days, true);
        vm.stopPrank();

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

        vm.expectRevert(abi.encodeWithSelector(RevenueSplitDAG.CuratorBpsTooHigh.selector, 201));
        vault.donate(FORK_B, 10e6, curator, 201);
        vm.stopPrank();
    }

    function _signTierQuote(
        uint256 signerPk,
        bytes32 projectId,
        uint256 tierId,
        uint256 minAmount,
        uint64 durationSeconds,
        uint256 sigExpiry,
        uint256 nonce
    ) internal view returns (bytes memory) {
        bytes32 structHash = keccak256(
            abi.encode(vault.TIER_QUOTE_TYPEHASH(), projectId, tierId, minAmount, durationSeconds, sigExpiry, nonce)
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", vault.domainSeparator(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerPk, digest);
        return abi.encodePacked(r, s, v);
    }

    function test_Crit03_RejectsMicroUsdcAndExcessiveBillingPeriodAndEnforcesTierConfigs() public {
        vm.startPrank(patron);
        usdc.approve(address(vault), 100e6);

        // 1 micro-USDC rejected with valid billing period
        vm.expectRevert(abi.encodeWithSelector(PatronageVault.AmountBelowMinimum.selector, 1, 1e6));
        vault.subscribe(FORK_B, 1, 1, 30 days, address(0), 0);

        // 3650 days (and 365 days + 1) rejected as InvalidDuration
        vm.expectRevert(PatronageVault.InvalidDuration.selector);
        vault.subscribe(FORK_B, 1, 10e6, 3650 days, address(0), 0);

        vm.expectRevert(PatronageVault.InvalidDuration.selector);
        vault.subscribe(FORK_B, 1, 10e6, 365 days + 1, address(0), 0);
        vm.stopPrank();

        // Unauthorized caller cannot configure tier
        vm.prank(patron);
        vm.expectRevert(PatronageVault.Unauthorized.selector);
        vault.setTierConfig(FORK_B, 3, 15e6, 30 days, true);

        // Project payout creator configures active tier 3 (15 USDC / 30 days)
        vm.prank(creatorB);
        vault.setTierConfig(FORK_B, 3, 15e6, 30 days, true);

        vm.startPrank(patron);
        // Underpaying configured tier reverts
        vm.expectRevert(abi.encodeWithSelector(PatronageVault.AmountBelowMinimum.selector, 10e6, 15e6));
        vault.subscribe(FORK_B, 3, 10e6, 30 days, address(0), 0);

        // Duration mismatch reverts
        vm.expectRevert(abi.encodeWithSelector(PatronageVault.TierDurationMismatch.selector, 60 days, 30 days));
        vault.subscribe(FORK_B, 3, 15e6, 60 days, address(0), 0);

        // Exact tier config succeeds
        vault.subscribe(FORK_B, 3, 15e6, 30 days, address(0), 0);
        assertEq(vault.subscriptionTier(FORK_B, patron), 3);
        vm.stopPrank();

        // Deactivate tier 3 while keeping minAmount > 0 -> TierInactive
        vm.prank(creatorB);
        vault.setTierConfig(FORK_B, 3, 15e6, 30 days, false);

        vm.prank(patron);
        vm.expectRevert(PatronageVault.TierInactive.selector);
        vault.subscribe(FORK_B, 3, 15e6, 30 days, address(0), 0);
    }

    function test_Crit03_SubscribeWithSigVerificationAndReplayProtection() public {
        uint256 sigExpiry = block.timestamp + 1 hours;
        uint256 nonce = 777;
        uint256 minAmount = 12e6;
        uint64 duration = 30 days;

        bytes memory validSig = _signTierQuote(quotePk, FORK_B, 4, minAmount, duration, sigExpiry, nonce);
        bytes memory badSig = _signTierQuote(0xBAD, FORK_B, 4, minAmount, duration, sigExpiry, nonce);

        vm.startPrank(patron);
        usdc.approve(address(vault), 100e6);

        // Wrong signer reverts
        vm.expectRevert(PatronageVault.InvalidQuoteSignature.selector);
        vault.subscribeWithSig(FORK_B, 4, 12e6, minAmount, duration, address(0), 0, sigExpiry, nonce, badSig);

        // Underpaying quote minAmount reverts
        vm.expectRevert(abi.encodeWithSelector(PatronageVault.AmountBelowMinimum.selector, 5e6, minAmount));
        vault.subscribeWithSig(FORK_B, 4, 5e6, minAmount, duration, address(0), 0, sigExpiry, nonce, validSig);

        // Valid quote succeeds (even when paying >= minAmount)
        vault.subscribeWithSig(FORK_B, 4, 15e6, minAmount, duration, curator, 200, sigExpiry, nonce, validSig);
        assertEq(vault.subscriptionTier(FORK_B, patron), 4);
        assertEq(vault.totalFundedUsdc(FORK_B), 15e6);

        // Replaying same nonce reverts
        vm.expectRevert(abi.encodeWithSelector(PatronageVault.NonceAlreadyUsed.selector, nonce));
        vault.subscribeWithSig(FORK_B, 4, 15e6, minAmount, duration, address(0), 0, sigExpiry, nonce, validSig);
        vm.stopPrank();

        // Expired signature reverts
        uint256 expiredAt = 100;
        vm.warp(expiredAt + 1);
        bytes memory expiredSig = _signTierQuote(quotePk, FORK_B, 4, minAmount, duration, expiredAt, nonce + 1);
        vm.prank(patron);
        vm.expectRevert(PatronageVault.SignatureExpired.selector);
        vault.subscribeWithSig(FORK_B, 4, 12e6, minAmount, duration, address(0), 0, expiredAt, nonce + 1, expiredSig);
    }

    function test_Low02_SweepExcessRecoversAccidentalTokensAndDocumentsDustFeeTruncation() public {
        address recovery = makeAddr("vaultRecovery");
        address attacker = makeAddr("vaultAttacker");

        // No balance -> InsufficientExcess
        vm.expectRevert(PatronageVault.InsufficientExcess.selector);
        vault.sweepExcess(address(usdc), recovery);

        // Accidental USDC and non-USDC ERC-20 transfers to PatronageVault
        MockUSDC otherToken = new MockUSDC();
        otherToken.mint(address(vault), 42e6);
        vm.prank(patron);
        usdc.transfer(address(vault), 7e6);

        // Non-owner reverts
        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, attacker));
        vault.sweepExcess(address(usdc), attacker);

        // Zero address guards
        vm.expectRevert(PatronageVault.ZeroAddress.selector);
        vault.sweepExcess(address(usdc), address(0));
        vm.expectRevert(PatronageVault.ZeroAddress.selector);
        vault.sweepExcess(address(0), recovery);

        // Sweep both accidental tokens cleanly
        vault.sweepExcess(address(usdc), recovery);
        vault.sweepExcess(address(otherToken), recovery);
        assertEq(usdc.balanceOf(recovery), 7e6);
        assertEq(otherToken.balanceOf(recovery), 42e6);
        assertEq(usdc.balanceOf(address(vault)), 0);
        assertEq(otherToken.balanceOf(address(vault)), 0);

        // Re-sweep reverts
        vm.expectRevert(PatronageVault.InsufficientExcess.selector);
        vault.sweepExcess(address(usdc), recovery);

        // Micro-fee truncation: at 250 bps, dust donation < 40 micro-USDC yields fee = 0 and 100% net
        vault.setProtocolFee(treasury, 250);
        vm.startPrank(patron);
        usdc.approve(address(vault), 39);
        vault.donate(FORK_B, 39, address(0), 0);
        vm.stopPrank();
        assertEq(usdc.balanceOf(treasury), 0);
        assertEq(dag.accountedBalances(address(usdc)), 39);
        assertEq(usdc.balanceOf(address(vault)), 0);
    }

    function test_R2High08_UnconfiguredTierRevertsTierInactive() public {
        vm.startPrank(patron);
        usdc.approve(address(vault), 50e6);

        // Tier 99 was never configured -> fail-closed TierInactive()
        vm.expectRevert(PatronageVault.TierInactive.selector);
        vault.subscribe(FORK_B, 99, 10e6, 30 days, address(0), 0);

        // Unknown project with unconfigured tier 1 -> fail-closed TierInactive()
        vm.expectRevert(PatronageVault.TierInactive.selector);
        vault.subscribe(GAME_A, 1, 10e6, 30 days, address(0), 0);
        vm.stopPrank();
    }

    function test_R2Crit02_TierSwitchConvertsProportionalRateInsteadOfStacking() public {
        uint256 startTs = 1_700_000_000;
        vm.warp(startTs);

        // Configure Cheap tier (1: $1 / 365 days) and VIP tier (2: $100 / 30 days) on GAME_A
        vm.startPrank(creatorA);
        vault.setTierConfig(GAME_A, 1, 1e6, 365 days, true);
        vault.setTierConfig(GAME_A, 2, 100e6, 30 days, true);
        vault.setTierConfig(GAME_A, 3, 5e6, 30 days, true);
        vm.stopPrank();

        usdc.mint(patron, 500e6);
        vm.startPrank(patron);
        usdc.approve(address(vault), 500e6);

        // 1. Buy Cheap tier ($1 / 365d) twice -> same-tier stacks to 730 days
        vault.subscribe(GAME_A, 1, 1e6, 365 days, address(0), 0);
        vault.subscribe(GAME_A, 1, 1e6, 365 days, address(0), 0);
        assertEq(vault.subscriptionExpiry(GAME_A, patron), uint64(startTs) + 730 days);
        assertEq(vault.subscriptionTier(GAME_A, patron), 1);

        // 2. Switch from Cheap ($1/365d, 730d remaining = $2 value) to VIP ($100/30d)
        // Expected converted = (730d * 1e6 * 30d) / (365d * 100e6) = 0.6 days = 51840 seconds
        vault.subscribe(GAME_A, 2, 100e6, 30 days, address(0), 0);
        uint64 expectedVipCarry = uint64((uint256(730 days) * 1e6 * uint256(30 days)) / (uint256(365 days) * 100e6));
        assertEq(expectedVipCarry, 51840);
        assertEq(vault.subscriptionTier(GAME_A, patron), 2);
        assertEq(vault.subscriptionExpiry(GAME_A, patron), uint64(startTs) + expectedVipCarry + 30 days);

        // 3. Downgrade from VIP ($100/30d, ~25d remaining) to Mid ($5/30d)
        // Carryover is capped at remaining (no infinite duration amplification!)
        vm.warp(startTs + 5 days + expectedVipCarry);
        uint64 remainingVip = vault.subscriptionExpiry(GAME_A, patron) - uint64(block.timestamp);
        assertEq(remainingVip, 25 days);

        vault.subscribe(GAME_A, 3, 5e6, 30 days, address(0), 0);
        assertEq(vault.subscriptionTier(GAME_A, patron), 3);
        assertEq(vault.subscriptionExpiry(GAME_A, patron), uint64(block.timestamp) + 25 days + 30 days);
        vm.stopPrank();
    }

    function test_Gate2_OverpaymentDoesNotAmplifyTierSwitch() public {
        uint256 startTs = 1_700_000_000;
        vm.warp(startTs);

        // Tier 1 ($1 / 30d) and VIP Tier 2 ($100 / 30d)
        vm.startPrank(creatorA);
        vault.setTierConfig(GAME_A, 1, 1e6, 30 days, true);
        vault.setTierConfig(GAME_A, 2, 100e6, 30 days, true);
        vm.stopPrank();

        usdc.mint(patron, 500e6);
        vm.startPrank(patron);
        usdc.approve(address(vault), 500e6);

        // Attacker buys Tier 1 ($1/30d) x2 = 60d, then overpays $100 once on Tier 1 -> 90d total
        vault.subscribe(GAME_A, 1, 1e6, 30 days, address(0), 0);
        vault.subscribe(GAME_A, 1, 1e6, 30 days, address(0), 0);
        vault.subscribe(GAME_A, 1, 100e6, 30 days, address(0), 0);
        assertEq(vault.subscriptionExpiry(GAME_A, patron), uint64(startTs) + 90 days);
        // Unit price stored must still be cfg.minAmount (1e6), NOT overpaid 100e6
        assertEq(vault.subscriptionLastAmount(GAME_A, patron), 1e6);

        // Switch to VIP Tier 2 ($100/30d): 90d of $1/30d = 0.9 days of VIP (77760s), NOT 90 days!
        vault.subscribe(GAME_A, 2, 100e6, 30 days, address(0), 0);
        uint64 expectedCarry = uint64((uint256(90 days) * 1e6 * uint256(30 days)) / (uint256(30 days) * 100e6));
        assertEq(expectedCarry, 77760);
        assertEq(vault.subscriptionExpiry(GAME_A, patron), uint64(startTs) + expectedCarry + 30 days);
        vm.stopPrank();
    }

    function test_Gate2_TierIdZeroReverts() public {
        vm.prank(creatorA);
        vm.expectRevert(PatronageVault.InvalidTierId.selector);
        vault.setTierConfig(GAME_A, 0, 10e6, 30 days, true);

        vm.startPrank(patron);
        usdc.approve(address(vault), 50e6);

        vm.expectRevert(PatronageVault.InvalidTierId.selector);
        vault.subscribe(GAME_A, 0, 10e6, 30 days, address(0), 0);

        bytes memory sig = _signTierQuote(quotePk, GAME_A, 0, 10e6, 30 days, block.timestamp + 1 hours, 9001);
        vm.expectRevert(PatronageVault.InvalidTierId.selector);
        vault.subscribeWithSig(GAME_A, 0, 10e6, 10e6, 30 days, address(0), 0, block.timestamp + 1 hours, 9001, sig);
        vm.stopPrank();
    }

    function test_Gate2_DeactivatedZeroedTierBlocksSubscribeWithSig() public {
        uint256 sigExpiry = block.timestamp + 1 hours;
        bytes memory sig1 = _signTierQuote(quotePk, GAME_A, 5, 10e6, 30 days, sigExpiry, 9101);
        bytes memory sig2 = _signTierQuote(quotePk, GAME_A, 5, 10e6, 30 days, sigExpiry, 9102);

        // Deactivate tier 5 with zeroed (0, 0, false)
        vm.prank(creatorA);
        vault.setTierConfig(GAME_A, 5, 0, 0, false);
        assertTrue(vault.tierDeactivated(GAME_A, 5));

        vm.startPrank(patron);
        usdc.approve(address(vault), 50e6);
        vm.expectRevert(PatronageVault.TierInactive.selector);
        vault.subscribeWithSig(GAME_A, 5, 10e6, 10e6, 30 days, address(0), 0, sigExpiry, 9101, sig1);
        vm.stopPrank();

        // Re-activating clears tierDeactivated and allows subscribeWithSig again
        vm.prank(creatorA);
        vault.setTierConfig(GAME_A, 5, 10e6, 30 days, true);
        assertFalse(vault.tierDeactivated(GAME_A, 5));

        vm.prank(patron);
        vault.subscribeWithSig(GAME_A, 5, 10e6, 10e6, 30 days, address(0), 0, sigExpiry, 9102, sig2);
        assertEq(vault.subscriptionTier(GAME_A, patron), 5);
    }

    function test_R3SecLow01_SameTierPriceIncreaseConvertsRemainingTimeProportionally() public {
        uint256 startTs = 1_700_000_000;
        vm.warp(startTs);

        // Tier 1 initially $10 / 30 days
        vm.prank(creatorA);
        vault.setTierConfig(GAME_A, 1, 10e6, 30 days, true);

        usdc.mint(patron, 200e6);
        vm.startPrank(patron);
        usdc.approve(address(vault), 200e6);
        vault.subscribe(GAME_A, 1, 10e6, 30 days, address(0), 0);
        assertEq(vault.subscriptionExpiry(GAME_A, patron), uint64(startTs) + 30 days);
        vm.stopPrank();

        // Creator doubles Tier 1 price in-place to $20 / 30 days
        vm.prank(creatorA);
        vault.setTierConfig(GAME_A, 1, 20e6, 30 days, true);

        // At day 10 (20 days remaining @ $10/30d), patron renews same Tier 1 at $20/30d
        vm.warp(startTs + 10 days);
        vm.prank(patron);
        vault.subscribe(GAME_A, 1, 20e6, 30 days, address(0), 0);

        // 20 days @ $10/30d converts to 10 days @ $20/30d + 30 days new = 40 days from nowTs (day 50)
        assertEq(vault.subscriptionExpiry(GAME_A, patron), uint64(startTs) + 50 days);
        assertEq(vault.subscriptionLastAmount(GAME_A, patron), 20e6);

        // Decreasing price ($20 -> $10) preserves remaining time without artificial inflation
        vm.prank(creatorA);
        vault.setTierConfig(GAME_A, 1, 10e6, 30 days, true);

        vm.warp(startTs + 20 days); // 30 days remaining
        vm.prank(patron);
        vault.subscribe(GAME_A, 1, 10e6, 30 days, address(0), 0);
        assertEq(vault.subscriptionExpiry(GAME_A, patron), uint64(startTs) + 80 days);
    }

    function test_Gate2_SameTierShortenedDurationInflatesRemainingCredit() public {
        uint256 startTs = 1_700_000_000;
        vm.warp(startTs);

        // Tier 1 starts at $10 / 365 days; Tier 2 is $100 / 30 days
        vm.startPrank(creatorA);
        vault.setTierConfig(GAME_A, 1, 10e6, 365 days, true);
        vault.setTierConfig(GAME_A, 2, 100e6, 30 days, true);
        vm.stopPrank();

        usdc.mint(patron, 200e6);
        vm.startPrank(patron);
        usdc.approve(address(vault), 200e6);
        vault.subscribe(GAME_A, 1, 10e6, 365 days, address(0), 0);
        assertEq(vault.subscriptionExpiry(GAME_A, patron), uint64(startTs) + 365 days);
        vm.stopPrank();

        // Creator raises Tier 1 per-day rate 365x by keeping minAmount=$10 and shortening duration to 1 day
        vm.prank(creatorA);
        vault.setTierConfig(GAME_A, 1, 10e6, 1 days, true);

        // Patron renews Tier 1 for $10 / 1 day:
        // Remaining 365 days at $10/365d ($10 value) must convert to 1 day at $10/1d, + 1 new day = 2 days total,
        // NOT 365 days + 1 day = 366 days!
        vm.prank(patron);
        vault.subscribe(GAME_A, 1, 10e6, 1 days, address(0), 0);
        assertEq(vault.subscriptionExpiry(GAME_A, patron), uint64(startTs) + 2 days);
    }
}

contract PatronageVaultDAGInvariantTest is Test {
    MockUSDC internal usdc;
    RevenueSplitDAG internal dag;
    PatronageVault internal vault;
    VaultDAGHandler internal handler;

    uint256 internal constant QUOTE_PK = 0xCAFE;
    address internal creatorA = makeAddr("invCreatorA");
    address internal creatorB = makeAddr("invCreatorB");
    address internal treasury = makeAddr("invTreasury");

    bytes32 internal constant GAME_A = keccak256("inv-a");
    bytes32 internal constant FORK_B = keccak256("inv-b");

    function setUp() public {
        usdc = new MockUSDC();
        dag = new RevenueSplitDAG();
        vault = new PatronageVault(address(usdc), address(dag), treasury, 250);
        vault.setQuoteSigner(vm.addr(QUOTE_PK));

        dag.setAllowedToken(address(usdc), true);
        dag.setAuthorizedRouter(address(vault), true);
        dag.registerProject(GAME_A, creatorA, bytes32(0), 0, 1500);
        dag.registerProject(FORK_B, creatorB, GAME_A, 3750, 1500);

        handler = new VaultDAGHandler(usdc, dag, vault, GAME_A, FORK_B, creatorA, creatorB, treasury, QUOTE_PK);
        targetContract(address(handler));
    }

    function invariant_ZeroStuckFundsAcrossVaultAndDAG() public view {
        assertEq(usdc.balanceOf(address(vault)), 0);
        uint256 dagBalance = usdc.balanceOf(address(dag));
        uint256 treasuryBalance = usdc.balanceOf(treasury);
        assertEq(dag.claimable(creatorA, address(usdc)) + dag.claimable(creatorB, address(usdc)), dagBalance);
        assertEq(dagBalance + treasuryBalance + handler.totalWithdrawn(), handler.totalPaid());
    }
}
