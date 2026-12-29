// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {MockUSDC} from "../src/MockUSDC.sol";
import {RevenueSplitDAG} from "../src/RevenueSplitDAG.sol";
import {ListingAndCurationStake} from "../src/ListingAndCurationStake.sol";

contract BlacklistableUSDC is MockUSDC {
    mapping(address => bool) public blacklisted;

    function setBlacklisted(address account, bool blocked) external {
        blacklisted[account] = blocked;
    }

    function _update(address from, address to, uint256 value) internal override {
        if (blacklisted[to] || blacklisted[from]) {
            revert("USDC: blacklisted");
        }
        super._update(from, to, value);
    }
}

contract StakeHandler is Test {
    ListingAndCurationStake public immutable stakeContract;
    MockUSDC public immutable usdc;

    bytes32[] public bondProjects;
    bytes32[] public stakeIds;
    uint256 public totalDeposited;
    uint256 public totalReturnedOrSlashed;

    constructor(ListingAndCurationStake stakeContract_, MockUSDC usdc_) {
        stakeContract = stakeContract_;
        usdc = usdc_;
    }

    function postBond(uint256 projectSeed, uint256 amountSeed, uint160 depositorSeed) external {
        bytes32 pid = keccak256(abi.encodePacked("bond", projectSeed % 8));
        (, , , bool active, , bool slashed) = stakeContract.listingBonds(pid);
        if (active || slashed) return;

        address depositor = address(uint160(bound(depositorSeed, 300, 310)));
        uint256 amount = bound(amountSeed, stakeContract.minListingBondUsdc(), 100e6);
        usdc.mint(depositor, amount);

        vm.startPrank(depositor);
        usdc.approve(address(stakeContract), amount);
        stakeContract.postListingBond(pid, amount);
        vm.stopPrank();

        bondProjects.push(pid);
        totalDeposited += amount;
    }

    function releaseBond(uint256 seed) external {
        if (bondProjects.length == 0) return;
        bytes32 pid = bondProjects[seed % bondProjects.length];
        (, uint256 amount, uint64 postedAt, bool active, bool locked, ) = stakeContract
            .listingBonds(pid);
        if (!active || locked) return;

        vm.warp(postedAt + stakeContract.BOND_CLEAN_PERIOD());
        (address depositor, , , , , ) = stakeContract.listingBonds(pid);
        vm.prank(depositor);
        stakeContract.releaseListingBond(pid);
        totalReturnedOrSlashed += amount;
    }

    function stakeCuration(
        uint256 projectSeed,
        uint256 saltSeed,
        uint256 amountSeed,
        uint160 curatorSeed
    ) external {
        bytes32 pid = keccak256(abi.encodePacked("proj", projectSeed % 5));
        bytes32 salt = keccak256(abi.encodePacked("salt", saltSeed % 10));
        address curator = address(uint160(bound(curatorSeed, 400, 410)));
        bytes32 sid = stakeContract.computeStakeId(curator, pid, salt);
        (, , , , bool active, , bool slashed) = stakeContract.curationStakes(sid);
        if (active || slashed) return;

        uint256 amount = bound(amountSeed, stakeContract.minCurationStakeUsdc(), 100e6);
        usdc.mint(curator, amount);

        vm.startPrank(curator);
        usdc.approve(address(stakeContract), amount);
        stakeContract.stakeCuration(pid, salt, amount);
        vm.stopPrank();

        stakeIds.push(sid);
        totalDeposited += amount;
    }

    function requestAndCompleteUnstake(uint256 seed) external {
        if (stakeIds.length == 0) return;
        bytes32 sid = stakeIds[seed % stakeIds.length];
        (address curator, , uint256 amount, uint64 unbondingEndsAt, bool active, bool locked, ) =
            stakeContract.curationStakes(sid);
        if (!active || locked) return;

        if (unbondingEndsAt == 0) {
            vm.prank(curator);
            stakeContract.requestUnstakeCuration(sid);
        } else {
            vm.warp(unbondingEndsAt);
            vm.prank(curator);
            stakeContract.completeUnstakeCuration(sid);
            totalReturnedOrSlashed += amount;
        }
    }
}

contract ListingAndCurationStakeTest is Test {
    MockUSDC internal usdc;
    ListingAndCurationStake internal stakeContract;

    address internal creator = makeAddr("creator");
    address internal curator = makeAddr("curator");
    address internal attacker = makeAddr("attacker");
    address internal treasury = makeAddr("treasury");
    address internal locker = makeAddr("locker");
    address internal stranger = makeAddr("stranger");

    bytes32 internal constant PROJECT_ID = keccak256("neon-hollow-2099");
    bytes32 internal constant LIST_SALT = keccak256("hidden-gems");

    function setUp() public {
        usdc = new MockUSDC();
        stakeContract = new ListingAndCurationStake(address(usdc));
        stakeContract.setProtocolTreasury(treasury);
        stakeContract.setAuthorizedLocker(locker, true);

        usdc.mint(creator, 500e6);
        usdc.mint(curator, 500e6);
        usdc.mint(attacker, 500e6);
    }

    function test_ListingBondPost30DaySelfReleaseSlashAndClear() public {
        vm.startPrank(creator);
        usdc.approve(address(stakeContract), 100e6);

        vm.expectRevert(
            abi.encodeWithSelector(
                ListingAndCurationStake.InsufficientListingBond.selector,
                5e6,
                10e6
            )
        );
        stakeContract.postListingBond(PROJECT_ID, 5e6);

        stakeContract.postListingBond(PROJECT_ID, 10e6);

        // Creator cannot self-release before 30 days
        vm.expectRevert(ListingAndCurationStake.BondCleanPeriodActive.selector);
        stakeContract.releaseListingBond(PROJECT_ID);
        vm.stopPrank();

        // Warp 30 days -> depositor can self-release trustlessly
        vm.warp(block.timestamp + stakeContract.BOND_CLEAN_PERIOD());
        vm.prank(creator);
        stakeContract.releaseListingBond(PROJECT_ID);
        assertEq(usdc.balanceOf(creator), 500e6);

        // Re-post, lock during dispute -> cannot release; slash defaults to treasury if address(0)
        vm.prank(creator);
        stakeContract.postListingBond(PROJECT_ID, 15e6);

        vm.prank(locker);
        stakeContract.setListingBondLock(PROJECT_ID, true);

        vm.warp(block.timestamp + stakeContract.BOND_CLEAN_PERIOD());
        vm.prank(creator);
        vm.expectRevert(ListingAndCurationStake.BondLocked.selector);
        stakeContract.releaseListingBond(PROJECT_ID);

        stakeContract.slashListingBond(PROJECT_ID, address(0));
        assertEq(usdc.balanceOf(treasury), 15e6);

        vm.prank(creator);
        vm.expectRevert(ListingAndCurationStake.BondSlashed.selector);
        stakeContract.postListingBond(PROJECT_ID, 15e6);

        stakeContract.clearSlashedBond(PROJECT_ID);

        vm.prank(creator);
        stakeContract.postListingBond(PROJECT_ID, 15e6);

        (, uint256 amt, , bool active, , bool slashed) = stakeContract.listingBonds(PROJECT_ID);
        assertEq(amt, 15e6);
        assertTrue(active);
        assertFalse(slashed);
    }

    function test_CurationStakeOnChainIdMinStake7DayUnbondingAndSlash() public {
        // Below minimum 5 USDC reverts
        vm.startPrank(curator);
        usdc.approve(address(stakeContract), 200e6);
        vm.expectRevert(
            abi.encodeWithSelector(
                ListingAndCurationStake.InsufficientCurationStake.selector,
                1e6,
                5e6
            )
        );
        stakeContract.stakeCuration(PROJECT_ID, LIST_SALT, 1e6);

        bytes32 stakeId = stakeContract.stakeCuration(PROJECT_ID, LIST_SALT, 50e6);
        vm.stopPrank();

        assertEq(stakeId, stakeContract.computeStakeId(curator, PROJECT_ID, LIST_SALT));
        assertTrue(stakeContract.hasActiveCurationStake(curator, PROJECT_ID));

        // Attacker using same projectId + salt gets a DIFFERENT stakeId and cannot squat curator's stake
        vm.startPrank(attacker);
        usdc.approve(address(stakeContract), 50e6);
        bytes32 attackerStakeId = stakeContract.stakeCuration(PROJECT_ID, LIST_SALT, 50e6);
        vm.stopPrank();
        assertTrue(attackerStakeId != stakeId);

        // Lock blocks unstake request
        vm.prank(locker);
        stakeContract.setCurationLock(stakeId, true);

        vm.prank(stranger);
        vm.expectRevert(ListingAndCurationStake.Unauthorized.selector);
        stakeContract.requestUnstakeCuration(stakeId);

        vm.prank(curator);
        vm.expectRevert(ListingAndCurationStake.StakeLocked.selector);
        stakeContract.requestUnstakeCuration(stakeId);

        vm.prank(locker);
        stakeContract.setCurationLock(stakeId, false);

        // 2-step unbonding (7 days) — referral eligibility revoked immediately upon request
        vm.startPrank(curator);
        stakeContract.requestUnstakeCuration(stakeId);
        assertFalse(stakeContract.hasActiveCurationStake(curator, PROJECT_ID));

        vm.expectRevert(ListingAndCurationStake.UnbondingPeriodActive.selector);
        stakeContract.completeUnstakeCuration(stakeId);

        vm.warp(block.timestamp + stakeContract.UNBONDING_PERIOD());
        stakeContract.completeUnstakeCuration(stakeId);
        vm.stopPrank();

        assertEq(usdc.balanceOf(curator), 500e6);
        assertFalse(stakeContract.hasActiveCurationStake(curator, PROJECT_ID));

        // Re-stake with new salt and partial slash (2500 bps = 25%) credits pull refund
        bytes32 salt2 = keccak256("salt-2");
        vm.prank(curator);
        bytes32 stakeId2 = stakeContract.stakeCuration(PROJECT_ID, salt2, 100e6);
        assertTrue(stakeContract.hasActiveCurationStake(curator, PROJECT_ID));

        stakeContract.slashCuration(stakeId2, 2500, address(0));
        assertEq(usdc.balanceOf(treasury), 25e6);
        assertEq(stakeContract.withdrawableRefunds(curator), 75e6);
        assertEq(usdc.balanceOf(curator), 400e6);
        assertFalse(stakeContract.hasActiveCurationStake(curator, PROJECT_ID));

        vm.prank(curator);
        stakeContract.withdrawRefund();
        assertEq(usdc.balanceOf(curator), 475e6);
        assertEq(stakeContract.withdrawableRefunds(curator), 0);

        vm.prank(curator);
        vm.expectRevert(ListingAndCurationStake.StakeSlashed.selector);
        stakeContract.stakeCuration(PROJECT_ID, salt2, 50e6);
    }

    function test_UnauthorizedOwnerCallsRevert() public {
        vm.startPrank(stranger);
        vm.expectRevert();
        stakeContract.slashListingBond(PROJECT_ID, treasury);

        vm.expectRevert();
        stakeContract.clearSlashedBond(PROJECT_ID);

        vm.expectRevert(ListingAndCurationStake.Unauthorized.selector);
        stakeContract.setCurationLock(keccak256("s"), true);

        vm.expectRevert();
        stakeContract.slashCuration(keccak256("s"), 1000, treasury);
        vm.stopPrank();
    }

    function test_High18_PostListingBondBlocksFrontrunnerWhenSplitDagConfigured() public {
        RevenueSplitDAG dag = new RevenueSplitDAG();
        stakeContract.setSplitDag(address(dag));

        // Unregistered project cannot have listing bond posted by attacker
        vm.startPrank(attacker);
        usdc.approve(address(stakeContract), 20e6);
        vm.expectRevert(ListingAndCurationStake.Unauthorized.selector);
        stakeContract.postListingBond(PROJECT_ID, 10e6);
        vm.stopPrank();

        // Register PROJECT_ID with payout = creator
        dag.registerProject(PROJECT_ID, creator, bytes32(0), 0, 1000);

        // Attacker still cannot frontrun creator's listing bond
        vm.prank(attacker);
        vm.expectRevert(ListingAndCurationStake.Unauthorized.selector);
        stakeContract.postListingBond(PROJECT_ID, 10e6);

        // Registered payout creator succeeds
        vm.startPrank(creator);
        usdc.approve(address(stakeContract), 10e6);
        stakeContract.postListingBond(PROJECT_ID, 10e6);
        vm.stopPrank();

        (address depositor, uint256 amt, , bool active, , ) = stakeContract.listingBonds(
            PROJECT_ID
        );
        assertEq(depositor, creator);
        assertEq(amt, 10e6);
        assertTrue(active);
    }

    function test_High18_UnbondingCuratorLosesReferralImmediatelyAndCanStillBeSlashed() public {
        vm.startPrank(curator);
        usdc.approve(address(stakeContract), 50e6);
        bytes32 stakeId = stakeContract.stakeCuration(PROJECT_ID, LIST_SALT, 50e6);
        assertTrue(stakeContract.hasActiveCurationStake(curator, PROJECT_ID));

        stakeContract.requestUnstakeCuration(stakeId);
        // Immediate revocation of referral eligibility while unbonding
        assertFalse(stakeContract.hasActiveCurationStake(curator, PROJECT_ID));
        vm.stopPrank();

        // Slashing during the 7-day unbonding window still succeeds without underflow
        stakeContract.slashCuration(stakeId, 5000, treasury);
        assertEq(usdc.balanceOf(treasury), 25e6);
        assertEq(stakeContract.withdrawableRefunds(curator), 25e6);
        assertFalse(stakeContract.hasActiveCurationStake(curator, PROJECT_ID));

        vm.prank(curator);
        stakeContract.withdrawRefund();
        assertEq(usdc.balanceOf(curator), 475e6);
    }

    function test_High18_BlacklistedCuratorDoesNotBrickSlashCuration() public {
        BlacklistableUSDC blUsdc = new BlacklistableUSDC();
        ListingAndCurationStake blStake = new ListingAndCurationStake(address(blUsdc));
        blStake.setProtocolTreasury(treasury);

        blUsdc.mint(curator, 100e6);
        vm.startPrank(curator);
        blUsdc.approve(address(blStake), 100e6);
        bytes32 stakeId = blStake.stakeCuration(PROJECT_ID, LIST_SALT, 100e6);
        vm.stopPrank();

        // Blacklist curator on USDC before partial slash
        blUsdc.setBlacklisted(curator, true);

        // Partial slash (5000 bps = 50%) must NOT revert despite blacklisted curator
        blStake.slashCuration(stakeId, 5000, treasury);
        assertEq(blUsdc.balanceOf(treasury), 50e6);
        assertEq(blStake.withdrawableRefunds(curator), 50e6);

        // Once unblacklisted, curator can pull refund
        blUsdc.setBlacklisted(curator, false);
        vm.prank(curator);
        blStake.withdrawRefund();
        assertEq(blUsdc.balanceOf(curator), 50e6);
        assertEq(blStake.withdrawableRefunds(curator), 0);
    }

    function test_R2High09Med12Low03_AuthorizedSlasherPostBondForAndSweepExcess() public {
        address slasher = makeAddr("slasher");
        address recovery = makeAddr("recovery");
        stakeContract.setAuthorizedSlasher(slasher, true);

        // Slasher cannot call onlyOwner admin functions
        vm.startPrank(slasher);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, slasher));
        stakeContract.setProtocolTreasury(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, slasher));
        stakeContract.setMinListingBondUsdc(1e6);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, slasher));
        stakeContract.pause();
        vm.stopPrank();

        // Neither locker nor slasher can early-release before 30 days; only owner can
        vm.startPrank(creator);
        usdc.approve(address(stakeContract), 50e6);
        stakeContract.postListingBond(PROJECT_ID, 20e6);
        vm.stopPrank();

        vm.prank(locker);
        vm.expectRevert(ListingAndCurationStake.Unauthorized.selector);
        stakeContract.releaseListingBond(PROJECT_ID);

        vm.prank(slasher);
        vm.expectRevert(ListingAndCurationStake.Unauthorized.selector);
        stakeContract.releaseListingBond(PROJECT_ID);

        // Owner can early-release bond cleanly
        stakeContract.releaseListingBond(PROJECT_ID);
        assertEq(stakeContract.totalAccountedUsdc(), 0);

        // postListingBondFor allows EOA to fund bond on behalf of registeredPayout (Safe/multisig),
        // while wrongDepositor reverts Unauthorized()
        RevenueSplitDAG dag = new RevenueSplitDAG();
        dag.registerProject(PROJECT_ID, creator, bytes32(0), 0, 1000);
        stakeContract.setSplitDag(address(dag));

        usdc.mint(stranger, 50e6);
        vm.startPrank(stranger);
        usdc.approve(address(stakeContract), 30e6);
        vm.expectRevert(ListingAndCurationStake.Unauthorized.selector);
        stakeContract.postListingBondFor(PROJECT_ID, 15e6, stranger);

        stakeContract.postListingBondFor(PROJECT_ID, 15e6, creator);
        vm.stopPrank();

        (address depositor, uint256 bondAmt, , bool active, , ) = stakeContract.listingBonds(PROJECT_ID);
        assertEq(depositor, creator);
        assertEq(bondAmt, 15e6);
        assertTrue(active);
        assertEq(stakeContract.totalAccountedUsdc(), 15e6);

        // Accidental USDC + stray ERC20 can be swept without touching accounted 15e6 bond
        vm.prank(attacker);
        usdc.transfer(address(stakeContract), 9e6);
        MockUSDC stray = new MockUSDC();
        stray.mint(address(stakeContract), 33e6);

        stakeContract.sweepExcess(address(usdc), recovery);
        stakeContract.sweepExcess(address(stray), recovery);
        assertEq(usdc.balanceOf(recovery), 9e6);
        assertEq(stray.balanceOf(recovery), 33e6);
        assertEq(usdc.balanceOf(address(stakeContract)), 15e6);

        vm.expectRevert(ListingAndCurationStake.InsufficientExcess.selector);
        stakeContract.sweepExcess(address(usdc), recovery);

        // Slasher cannot slash unlocked bond, before SLASH_LOCK_DELAY, or to arbitrary recipient
        vm.prank(slasher);
        vm.expectRevert(ListingAndCurationStake.BondNotLocked.selector);
        stakeContract.slashListingBond(PROJECT_ID, treasury);

        vm.prank(locker);
        stakeContract.setListingBondLock(PROJECT_ID, true);

        vm.prank(slasher);
        vm.expectRevert(ListingAndCurationStake.SlashDelayActive.selector);
        stakeContract.slashListingBond(PROJECT_ID, treasury);

        vm.warp(block.timestamp + stakeContract.SLASH_LOCK_DELAY());

        vm.prank(slasher);
        vm.expectRevert(ListingAndCurationStake.Unauthorized.selector);
        stakeContract.slashListingBond(PROJECT_ID, stranger);

        // Slasher can slash locked & delayed listing bond to protocolTreasury
        vm.prank(slasher);
        stakeContract.slashListingBond(PROJECT_ID, treasury);
        assertEq(usdc.balanceOf(treasury), 15e6);
        assertEq(stakeContract.totalAccountedUsdc(), 0);

        vm.startPrank(curator);
        usdc.approve(address(stakeContract), 40e6);
        bytes32 stakeId = stakeContract.stakeCuration(PROJECT_ID, LIST_SALT, 40e6);
        vm.stopPrank();

        // Slasher cannot exceed MAX_SLASHER_BPS (5000), slash unlocked stake, before delay, or to arbitrary recipient
        vm.prank(slasher);
        vm.expectRevert(abi.encodeWithSelector(ListingAndCurationStake.InvalidSlashBps.selector, 5001));
        stakeContract.slashCuration(stakeId, 5001, treasury);

        vm.prank(slasher);
        vm.expectRevert(ListingAndCurationStake.StakeNotLocked.selector);
        stakeContract.slashCuration(stakeId, 2500, treasury);

        vm.prank(locker);
        stakeContract.setCurationLock(stakeId, true);

        vm.prank(slasher);
        vm.expectRevert(ListingAndCurationStake.SlashDelayActive.selector);
        stakeContract.slashCuration(stakeId, 2500, treasury);

        vm.warp(block.timestamp + stakeContract.SLASH_LOCK_DELAY());

        vm.prank(slasher);
        vm.expectRevert(ListingAndCurationStake.Unauthorized.selector);
        stakeContract.slashCuration(stakeId, 2500, stranger);

        vm.prank(slasher);
        stakeContract.slashCuration(stakeId, 2500, treasury);
        assertEq(stakeContract.totalAccountedUsdc(), 30e6);

        vm.prank(curator);
        stakeContract.withdrawRefund();
        assertEq(stakeContract.totalAccountedUsdc(), 0);
        assertEq(usdc.balanceOf(address(stakeContract)), 0);
    }

    function test_R3SecHigh03_SlasherAllowsRegisteredPayoutAndResetsLockDelayOnUnlock() public {
        address slasher = makeAddr("slasher");
        stakeContract.setAuthorizedSlasher(slasher, true);

        RevenueSplitDAG dag = new RevenueSplitDAG();
        dag.registerProject(PROJECT_ID, creator, bytes32(0), 0, 1000);
        stakeContract.setSplitDag(address(dag));

        vm.startPrank(creator);
        usdc.approve(address(stakeContract), 20e6);
        stakeContract.postListingBond(PROJECT_ID, 20e6);
        vm.stopPrank();

        // Lock, warp 12h, unlock -> lockedAt cleared -> re-lock requires fresh 24h delay
        vm.prank(locker);
        stakeContract.setListingBondLock(PROJECT_ID, true);
        vm.warp(block.timestamp + 12 hours);

        vm.prank(locker);
        stakeContract.setListingBondLock(PROJECT_ID, false);
        assertEq(stakeContract.listingBondLockedAt(PROJECT_ID), 0);

        vm.prank(locker);
        stakeContract.setListingBondLock(PROJECT_ID, true);
        vm.warp(block.timestamp + 12 hours);

        vm.prank(slasher);
        vm.expectRevert(ListingAndCurationStake.SlashDelayActive.selector);
        stakeContract.slashListingBond(PROJECT_ID, treasury);

        vm.warp(block.timestamp + 12 hours);
        // R4-SEC-HIGH-01: Slasher cannot redirect bond even to splitDag.getPayout(PROJECT_ID)
        vm.prank(slasher);
        vm.expectRevert(ListingAndCurationStake.Unauthorized.selector);
        stakeContract.slashListingBond(PROJECT_ID, creator);

        // Slasher can direct bond strictly to protocolTreasury
        vm.prank(slasher);
        stakeContract.slashListingBond(PROJECT_ID, treasury);
        assertEq(usdc.balanceOf(treasury), 20e6);
        assertEq(usdc.balanceOf(creator), 480e6);

        // Curation stake lock reset & strict protocolTreasury enforcement at MAX_SLASHER_BPS (5000)
        vm.startPrank(curator);
        usdc.approve(address(stakeContract), 40e6);
        bytes32 stakeId = stakeContract.stakeCuration(PROJECT_ID, LIST_SALT, 40e6);
        vm.stopPrank();

        vm.prank(locker);
        stakeContract.setCurationLock(stakeId, true);
        vm.warp(block.timestamp + 12 hours);
        vm.prank(locker);
        stakeContract.setCurationLock(stakeId, false);
        assertEq(stakeContract.curationStakeLockedAt(stakeId), 0);

        vm.prank(locker);
        stakeContract.setCurationLock(stakeId, true);
        vm.warp(block.timestamp + stakeContract.SLASH_LOCK_DELAY());

        // R4-SEC-HIGH-01: Slasher cannot redirect curation stake to splitDag.getPayout(PROJECT_ID)
        vm.prank(slasher);
        vm.expectRevert(ListingAndCurationStake.Unauthorized.selector);
        stakeContract.slashCuration(stakeId, 5000, creator);

        vm.prank(slasher);
        stakeContract.slashCuration(stakeId, 5000, treasury);
        assertEq(usdc.balanceOf(treasury), 40e6);
        assertEq(usdc.balanceOf(creator), 480e6);
        assertEq(stakeContract.withdrawableRefunds(curator), 20e6);
    }

    function test_R4SecHigh01_OwnerRetainsArbitraryRecipientWhileSlasherStrictTreasury() public {
        address slasher = makeAddr("slasher");
        address victim = makeAddr("victim");
        stakeContract.setAuthorizedSlasher(slasher, true);

        RevenueSplitDAG dag = new RevenueSplitDAG();
        dag.registerProject(PROJECT_ID, creator, bytes32(0), 0, 1000);
        stakeContract.setSplitDag(address(dag));

        vm.startPrank(creator);
        usdc.approve(address(stakeContract), 20e6);
        stakeContract.postListingBond(PROJECT_ID, 20e6);
        vm.stopPrank();

        vm.prank(locker);
        stakeContract.setListingBondLock(PROJECT_ID, true);
        vm.warp(block.timestamp + stakeContract.SLASH_LOCK_DELAY());

        // Non-owner slasher is rejected for both victim and registered project payout
        vm.startPrank(slasher);
        vm.expectRevert(ListingAndCurationStake.Unauthorized.selector);
        stakeContract.slashListingBond(PROJECT_ID, victim);
        vm.expectRevert(ListingAndCurationStake.Unauthorized.selector);
        stakeContract.slashListingBond(PROJECT_ID, creator);
        vm.stopPrank();

        // Owner (governance timelock) retains arbitrary non-zero recipient flexibility
        stakeContract.slashListingBond(PROJECT_ID, victim);
        assertEq(usdc.balanceOf(victim), 20e6);

        // Same for slashCuration: owner can direct slash to arbitrary non-zero victim
        vm.startPrank(curator);
        usdc.approve(address(stakeContract), 40e6);
        bytes32 stakeId = stakeContract.stakeCuration(PROJECT_ID, LIST_SALT, 40e6);
        vm.stopPrank();

        stakeContract.slashCuration(stakeId, 10_000, victim);
        assertEq(usdc.balanceOf(victim), 60e6);
    }
}

contract ListingAndCurationStakeInvariantTest is Test {
    MockUSDC internal usdc;
    ListingAndCurationStake internal stakeContract;
    StakeHandler internal handler;

    function setUp() public {
        usdc = new MockUSDC();
        stakeContract = new ListingAndCurationStake(address(usdc));
        handler = new StakeHandler(stakeContract, usdc);
        targetContract(address(handler));
    }

    function invariant_ConservationOfEscrowedUsdc() public view {
        assertEq(
            usdc.balanceOf(address(stakeContract)) + handler.totalReturnedOrSlashed(),
            handler.totalDeposited()
        );
    }
}
