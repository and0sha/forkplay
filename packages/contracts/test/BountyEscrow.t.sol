// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {MockUSDC} from "../src/MockUSDC.sol";
import {BountyEscrow} from "../src/BountyEscrow.sol";

contract BlacklistableBountyUSDC is MockUSDC {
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

contract BountyEscrowTest is Test {
    MockUSDC internal usdc;
    BountyEscrow internal escrow;

    uint256 internal oraclePk = 0xA11CE;
    address internal oracleSigner;
    uint256 internal wrongPk = 0xBAD;

    address internal funder1 = makeAddr("funder1");
    address internal funder2 = makeAddr("funder2");
    address internal funder3 = makeAddr("funder3");
    address internal winner = makeAddr("winner");
    address internal coauthor = makeAddr("coauthor");
    address internal stranger = makeAddr("stranger");

    bytes32 internal constant BOUNTY_ID = keccak256("forkplay-demos/iron-hollow#42");
    uint256 internal nextCreateNonce = 1;

    function setUp() public {
        oracleSigner = vm.addr(oraclePk);
        usdc = new MockUSDC();
        escrow = new BountyEscrow(address(usdc), oracleSigner);

        usdc.mint(funder1, 10_000e6);
        usdc.mint(funder2, 10_000e6);
        usdc.mint(funder3, 10_000e6);
        usdc.mint(stranger, 10_000e6);
    }

    function _signCreate(
        uint256 signerPk,
        bytes32 bountyId,
        address creator,
        uint64 deadline,
        uint256 nonce,
        uint256 sigExpiry
    ) internal view returns (bytes memory) {
        bytes32 structHash = keccak256(
            abi.encode(escrow.CREATE_TYPEHASH(), bountyId, creator, deadline, nonce, sigExpiry)
        );
        bytes32 digest = keccak256(
            abi.encodePacked("\x19\x01", escrow.domainSeparator(), structHash)
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerPk, digest);
        return abi.encodePacked(r, s, v);
    }

    function _signClaim(
        uint256 signerPk,
        bytes32 bountyId,
        address[] memory recipients,
        uint16[] memory bps,
        uint256 prNumber,
        uint256 nonce,
        uint256 sigExpiry
    ) internal view returns (bytes memory) {
        bytes32 recipientsHash = keccak256(abi.encode(recipients, bps));
        bytes32 structHash = keccak256(
            abi.encode(
                escrow.CLAIM_TYPEHASH(),
                bountyId,
                recipientsHash,
                prNumber,
                nonce,
                sigExpiry
            )
        );
        bytes32 digest = keccak256(
            abi.encodePacked("\x19\x01", escrow.domainSeparator(), structHash)
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerPk, digest);
        return abi.encodePacked(r, s, v);
    }

    function _createBounty(
        bytes32 bountyId,
        address creator,
        uint64 deadline,
        uint256 initialAmount
    ) internal {
        uint256 nonce = nextCreateNonce++;
        uint256 sigExpiry = block.timestamp + 1 hours;
        bytes memory sig = _signCreate(oraclePk, bountyId, creator, deadline, nonce, sigExpiry);

        vm.startPrank(creator);
        usdc.approve(address(escrow), initialAmount);
        escrow.createBountyWithSig(bountyId, creator, deadline, initialAmount, nonce, sigExpiry, sig);
        vm.stopPrank();
    }

    function test_Prevents1WeiCreatorAndDeadlineSquatting() public {
        uint64 deadline = uint64(block.timestamp + 7 days);
        uint256 sigExpiry = block.timestamp + 1 hours;

        // Attacker with fake oracle signature cannot create bounty
        bytes memory badSig = _signCreate(wrongPk, BOUNTY_ID, stranger, deadline, 99, sigExpiry);
        vm.startPrank(stranger);
        usdc.approve(address(escrow), 1);
        vm.expectRevert(BountyEscrow.InvalidOracleSignature.selector);
        escrow.createBountyWithSig(BOUNTY_ID, stranger, deadline, 1, 99, sigExpiry, badSig);
        vm.stopPrank();

        // Legitimate oracle-signed creation works
        _createBounty(BOUNTY_ID, funder1, deadline, 100e6);

        // Duplicate creation reverts
        bytes memory dupSig = _signCreate(oraclePk, BOUNTY_ID, stranger, deadline, 100, sigExpiry);
        vm.prank(stranger);
        vm.expectRevert(BountyEscrow.BountyAlreadyExists.selector);
        escrow.createBountyWithSig(BOUNTY_ID, stranger, deadline, 0, 100, sigExpiry, dupSig);
    }

    function test_Crit06_RejectsThirdPartyFrontrunOfCreateBountyWithSig() public {
        bytes32 frontrunBountyId = keccak256("frontrun-bounty");
        uint64 deadline = uint64(block.timestamp + 7 days);
        uint256 sigExpiry = block.timestamp + 1 hours;
        uint256 nonce = nextCreateNonce++;

        bytes memory victimSig = _signCreate(
            oraclePk,
            frontrunBountyId,
            funder1,
            deadline,
            nonce,
            sigExpiry
        );

        // Attacker attempts to frontrun funder1's oracle signature with initialAmount = 1
        vm.startPrank(stranger);
        usdc.approve(address(escrow), 1);
        vm.expectRevert(BountyEscrow.Unauthorized.selector);
        escrow.createBountyWithSig(
            frontrunBountyId,
            funder1,
            deadline,
            1,
            nonce,
            sigExpiry,
            victimSig
        );
        vm.stopPrank();

        // Legitimate creator funder1 can still use the unconsumed signature
        vm.startPrank(funder1);
        usdc.approve(address(escrow), 200e6);
        escrow.createBountyWithSig(
            frontrunBountyId,
            funder1,
            deadline,
            200e6,
            nonce,
            sigExpiry,
            victimSig
        );
        vm.stopPrank();

        (uint256 totalEscrowed, , address creator, , , ) = escrow.bounties(frontrunBountyId);
        assertEq(totalEscrowed, 200e6);
        assertEq(creator, funder1);
    }

    function test_CrowdfundAndRefundAfterDeadlinePlusGracePeriod() public {
        uint64 deadline = uint64(block.timestamp + 7 days);

        _createBounty(BOUNTY_ID, funder1, deadline, 200e6);

        vm.startPrank(funder2);
        usdc.approve(address(escrow), 150e6);
        escrow.fundBounty(BOUNTY_ID, 150e6);
        vm.stopPrank();

        vm.startPrank(funder3);
        usdc.approve(address(escrow), 150e6);
        escrow.fundBounty(BOUNTY_ID, 150e6);
        vm.stopPrank();

        (
            uint256 totalEscrowed,
            uint64 storedDeadline,
            address creator,
            BountyEscrow.BountyStatus status,
            bool prLocked,
            uint256 contributorCount
        ) = escrow.bounties(BOUNTY_ID);
        assertEq(totalEscrowed, 500e6);
        assertEq(storedDeadline, deadline);
        assertEq(creator, funder1);
        assertEq(uint8(status), uint8(BountyEscrow.BountyStatus.Open));
        assertFalse(prLocked);
        assertEq(contributorCount, 3);

        // Cannot refund before deadline + CLAIM_GRACE_PERIOD
        vm.warp(deadline + 1 days);
        vm.prank(funder1);
        vm.expectRevert(BountyEscrow.BountyNotRefundable.selector);
        escrow.refund(BOUNTY_ID);

        vm.warp(deadline + escrow.CLAIM_GRACE_PERIOD() + 1);

        vm.prank(funder1);
        escrow.refund(BOUNTY_ID);
        assertEq(usdc.balanceOf(funder1), 10_000e6);

        vm.prank(funder1);
        vm.expectRevert(BountyEscrow.NothingToRefund.selector);
        escrow.refund(BOUNTY_ID);

        vm.prank(funder2);
        escrow.refund(BOUNTY_ID);
        assertEq(usdc.balanceOf(funder2), 10_000e6);
    }

    function test_CancelBountyRestrictions() public {
        uint64 deadline = uint64(block.timestamp + 7 days);

        _createBounty(BOUNTY_ID, funder1, deadline, 100e6);

        vm.prank(stranger);
        vm.expectRevert(BountyEscrow.Unauthorized.selector);
        escrow.cancelBounty(BOUNTY_ID);

        // PR lock prevents creator cancel
        escrow.setPrSubmittedLock(BOUNTY_ID, true);
        vm.prank(funder1);
        vm.expectRevert(BountyEscrow.PrSubmittedLockActive.selector);
        escrow.cancelBounty(BOUNTY_ID);

        escrow.setPrSubmittedLock(BOUNTY_ID, false);

        // External contributor prevents creator cancel
        vm.startPrank(funder2);
        usdc.approve(address(escrow), 50e6);
        escrow.fundBounty(BOUNTY_ID, 50e6);
        vm.stopPrank();

        vm.prank(funder1);
        vm.expectRevert(BountyEscrow.ExternalContributorsPresent.selector);
        escrow.cancelBounty(BOUNTY_ID);

        // Owner emergency cancel works
        escrow.cancelBounty(BOUNTY_ID);
        vm.prank(funder1);
        escrow.refund(BOUNTY_ID);
        assertEq(usdc.balanceOf(funder1), 10_000e6);

        // Sole contributor creator can cancel cleanly when unlocked
        bytes32 soleBounty = keccak256("sole-bounty");
        _createBounty(soleBounty, funder1, deadline, 100e6);
        vm.prank(funder1);
        escrow.cancelBounty(soleBounty);
        vm.prank(funder1);
        escrow.refund(soleBounty);
        assertEq(usdc.balanceOf(funder1), 10_000e6);
    }

    function test_ChallengeWindowFinalizeChallengeResolveAndPullWithdraw() public {
        uint64 deadline = uint64(block.timestamp + 7 days);
        _createBounty(BOUNTY_ID, funder1, deadline, 500e6);

        address[] memory recipients = new address[](2);
        recipients[0] = winner;
        recipients[1] = coauthor;
        uint16[] memory bps = new uint16[](2);
        bps[0] = 7500;
        bps[1] = 2500;

        uint256 sigExpiry = block.timestamp + 1 hours;
        bytes memory sig = _signClaim(oraclePk, BOUNTY_ID, recipients, bps, 7, 1, sigExpiry);

        escrow.submitBountyClaimWithSig(BOUNTY_ID, recipients, bps, 7, 1, sigExpiry, sig);
        (, , , BountyEscrow.BountyStatus status, , ) = escrow.bounties(BOUNTY_ID);
        assertEq(uint8(status), uint8(BountyEscrow.BountyStatus.PendingSettlement));

        // Finalizing before 48h reverts
        vm.expectRevert(BountyEscrow.ChallengeWindowOpen.selector);
        escrow.finalizeBountyClaim(BOUNTY_ID);

        // Non-contributor cannot challenge
        vm.prank(stranger);
        vm.expectRevert(BountyEscrow.Unauthorized.selector);
        escrow.challengeBountyClaim(BOUNTY_ID);

        // Contributor challenges (posting challengeBondUsdc), then owner rejects fraudulent claim -> back to Open
        uint256 balBeforeChallenge = usdc.balanceOf(funder1);
        vm.startPrank(funder1);
        usdc.approve(address(escrow), escrow.challengeBondUsdc());
        escrow.challengeBountyClaim(BOUNTY_ID);
        vm.stopPrank();
        assertEq(escrow.claimChallenger(BOUNTY_ID), funder1);
        assertEq(escrow.claimChallengeBond(BOUNTY_ID), escrow.challengeBondUsdc());
        assertEq(usdc.balanceOf(funder1), balBeforeChallenge - escrow.challengeBondUsdc());

        vm.expectRevert(BountyEscrow.ClaimIsChallenged.selector);
        escrow.finalizeBountyClaim(BOUNTY_ID);

        uint256 expectedBond = escrow.challengeBondUsdc();
        escrow.resolveChallenge(BOUNTY_ID, true);
        (, , , status, , ) = escrow.bounties(BOUNTY_ID);
        assertEq(uint8(status), uint8(BountyEscrow.BountyStatus.Open));
        assertEq(escrow.claimable(funder1), expectedBond);
        assertEq(usdc.balanceOf(funder1), balBeforeChallenge - expectedBond);
        vm.prank(funder1);
        escrow.withdraw();
        assertEq(usdc.balanceOf(funder1), balBeforeChallenge);
        assertEq(escrow.claimChallenger(BOUNTY_ID), address(0));
        assertEq(escrow.claimChallengeBond(BOUNTY_ID), 0);

        // Submit valid claim within CLAIM_GRACE_PERIOD after deadline
        vm.warp(deadline + 2 days);
        sigExpiry = block.timestamp + 1 hours;
        bytes memory sig2 = _signClaim(oraclePk, BOUNTY_ID, recipients, bps, 8, 2, sigExpiry);
        escrow.submitBountyClaimWithSig(BOUNTY_ID, recipients, bps, 8, 2, sigExpiry, sig2);

        vm.warp(block.timestamp + 48 hours);
        escrow.finalizeBountyClaim(BOUNTY_ID);

        assertEq(escrow.claimable(winner), 375e6);
        assertEq(escrow.claimable(coauthor), 125e6);
        assertEq(usdc.balanceOf(winner), 0);

        vm.prank(winner);
        escrow.withdraw();
        vm.prank(coauthor);
        escrow.withdraw();

        assertEq(usdc.balanceOf(winner), 375e6);
        assertEq(usdc.balanceOf(coauthor), 125e6);
        assertEq(escrow.claimable(winner), 0);
    }

    function test_ImmediateSettlementWhenChallengeWindowZeroAndRemainder() public {
        escrow.setChallengeWindow(0);
        uint64 deadline = uint64(block.timestamp + 7 days);
        _createBounty(BOUNTY_ID, funder2, deadline, 1_000_101);

        address[] memory r2 = new address[](2);
        r2[0] = winner;
        r2[1] = coauthor;
        uint16[] memory b2 = new uint16[](2);
        b2[0] = 6667;
        b2[1] = 3333;

        uint256 sigExpiry = block.timestamp + 1 hours;
        bytes memory sig = _signClaim(oraclePk, BOUNTY_ID, r2, b2, 11, 2, sigExpiry);
        escrow.submitBountyClaimWithSig(BOUNTY_ID, r2, b2, 11, 2, sigExpiry, sig);

        uint256 coauthorShare = (uint256(1_000_101) * 3333) / 10_000;
        uint256 winnerShare = 1_000_101 - coauthorShare;

        vm.prank(coauthor);
        escrow.withdraw();
        vm.prank(winner);
        escrow.withdraw();

        assertEq(usdc.balanceOf(coauthor), coauthorShare);
        assertEq(usdc.balanceOf(winner), winnerShare);
    }

    function test_ClaimRejectsInvalidConditions() public {
        uint64 deadline = uint64(block.timestamp + 1 days);
        _createBounty(BOUNTY_ID, funder1, deadline, 100e6);

        address[] memory recipients = new address[](1);
        recipients[0] = winner;
        uint16[] memory bps = new uint16[](1);
        bps[0] = 10_000;

        uint256 sigExpiry = block.timestamp + 20 days;

        // Wrong signer
        bytes memory badSig = _signClaim(wrongPk, BOUNTY_ID, recipients, bps, 1, 10, sigExpiry);
        vm.expectRevert(BountyEscrow.InvalidOracleSignature.selector);
        escrow.submitBountyClaimWithSig(BOUNTY_ID, recipients, bps, 1, 10, sigExpiry, badSig);

        // Invalid bps sum
        uint16[] memory badBps = new uint16[](1);
        badBps[0] = 9999;
        bytes memory badBpsSig = _signClaim(oraclePk, BOUNTY_ID, recipients, badBps, 1, 11, sigExpiry);
        vm.expectRevert(abi.encodeWithSelector(BountyEscrow.InvalidBpsSum.selector, 9999));
        escrow.submitBountyClaimWithSig(BOUNTY_ID, recipients, badBps, 1, 11, sigExpiry, badBpsSig);

        // Expired sigExpiry
        uint256 pastExpiry = block.timestamp - 1;
        bytes memory expiredSig = _signClaim(oraclePk, BOUNTY_ID, recipients, bps, 1, 12, pastExpiry);
        vm.expectRevert(BountyEscrow.SignatureExpired.selector);
        escrow.submitBountyClaimWithSig(BOUNTY_ID, recipients, bps, 1, 12, pastExpiry, expiredSig);

        // After deadline + CLAIM_GRACE_PERIOD must revert
        vm.warp(deadline + escrow.CLAIM_GRACE_PERIOD() + 1);
        bytes memory lateSig = _signClaim(oraclePk, BOUNTY_ID, recipients, bps, 1, 13, sigExpiry);
        vm.expectRevert(BountyEscrow.BountyExpired.selector);
        escrow.submitBountyClaimWithSig(BOUNTY_ID, recipients, bps, 1, 13, sigExpiry, lateSig);
    }

    function testFuzz_CrowdfundClaimAndWithdrawConservesUsdc(
        uint256 amount1,
        uint256 amount2,
        uint16 splitBps
    ) public {
        uint256 a1 = bound(amount1, escrow.MIN_CONTRIBUTION_USDC(), 1_000_000e6);
        uint256 a2 = bound(amount2, escrow.MIN_CONTRIBUTION_USDC(), 1_000_000e6);
        uint16 b0 = uint16(bound(splitBps, 1, 9_999));
        uint16 b1 = 10_000 - b0;

        escrow.setChallengeWindow(0);
        bytes32 bId = keccak256(abi.encodePacked("fuzz", a1, a2, b0));
        uint64 deadline = uint64(block.timestamp + 7 days);

        usdc.mint(funder1, a1);
        usdc.mint(funder2, a2);
        _createBounty(bId, funder1, deadline, a1);

        vm.startPrank(funder2);
        usdc.approve(address(escrow), a2);
        escrow.fundBounty(bId, a2);
        vm.stopPrank();

        address[] memory r = new address[](2);
        r[0] = winner;
        r[1] = coauthor;
        uint16[] memory b = new uint16[](2);
        b[0] = b0;
        b[1] = b1;

        uint256 sigExpiry = block.timestamp + 1 hours;
        uint256 nonce = uint256(keccak256(abi.encodePacked(bId, a1, a2)));
        bytes memory sig = _signClaim(oraclePk, bId, r, b, 55, nonce, sigExpiry);
        escrow.submitBountyClaimWithSig(bId, r, b, 55, nonce, sigExpiry, sig);

        assertEq(escrow.claimable(winner) + escrow.claimable(coauthor), a1 + a2);

        if (escrow.claimable(winner) > 0) {
            vm.prank(winner);
            escrow.withdraw();
        }
        if (escrow.claimable(coauthor) > 0) {
            vm.prank(coauthor);
            escrow.withdraw();
        } else {
            vm.prank(coauthor);
            vm.expectRevert(BountyEscrow.NothingToWithdraw.selector);
            escrow.withdraw();
        }

        assertEq(escrow.claimable(winner), 0);
        assertEq(escrow.claimable(coauthor), 0);
        assertEq(usdc.balanceOf(winner) + usdc.balanceOf(coauthor), a1 + a2);
        assertEq(usdc.balanceOf(address(escrow)), 0);
    }

    function test_High10_ChallengeAndOwnerCancelPendingClaimWorkWhilePaused() public {
        uint64 deadline = uint64(block.timestamp + 7 days);
        _createBounty(BOUNTY_ID, funder1, deadline, 200e6);

        address[] memory recipients = new address[](1);
        recipients[0] = stranger;
        uint16[] memory bps = new uint16[](1);
        bps[0] = 10_000;

        uint256 sigExpiry = block.timestamp + 1 hours;
        bytes memory sig = _signClaim(oraclePk, BOUNTY_ID, recipients, bps, 99, 501, sigExpiry);
        escrow.submitBountyClaimWithSig(BOUNTY_ID, recipients, bps, 99, 501, sigExpiry, sig);

        // Owner pauses during compromised-oracle incident
        escrow.pause();

        // Contributor can still challenge while paused
        vm.startPrank(funder1);
        usdc.approve(address(escrow), escrow.challengeBondUsdc());
        escrow.challengeBountyClaim(BOUNTY_ID);
        vm.stopPrank();

        // Even after challenge window expires while paused, owner can cancel pending claim & credit bond
        uint256 bondAmt = escrow.challengeBondUsdc();
        vm.warp(block.timestamp + escrow.challengeWindowSeconds() + 1);
        escrow.ownerCancelPendingClaim(BOUNTY_ID);

        (, , , BountyEscrow.BountyStatus status, , ) = escrow.bounties(BOUNTY_ID);
        assertEq(uint8(status), uint8(BountyEscrow.BountyStatus.Cancelled));
        assertEq(escrow.claimChallengeBond(BOUNTY_ID), 0);
        assertEq(escrow.claimable(funder1), bondAmt);
        assertEq(usdc.balanceOf(funder1), 10_000e6 - 200e6 - bondAmt);

        vm.prank(funder1);
        escrow.refund(BOUNTY_ID);
        vm.prank(funder1);
        escrow.withdraw();
        assertEq(usdc.balanceOf(funder1), 10_000e6);

        // Also test cancelling an unchallenged pending claim while paused after window expiry
        bytes32 bounty2 = keccak256("high10-unchallenged");
        escrow.unpause();
        _createBounty(bounty2, funder2, uint64(block.timestamp + 7 days), 100e6);
        sigExpiry = block.timestamp + 1 hours;
        bytes memory sig2 = _signClaim(oraclePk, bounty2, recipients, bps, 100, 502, sigExpiry);
        escrow.submitBountyClaimWithSig(bounty2, recipients, bps, 100, 502, sigExpiry, sig2);

        escrow.pause();
        vm.warp(block.timestamp + escrow.challengeWindowSeconds() + 1);
        escrow.ownerCancelPendingClaim(bounty2);

        escrow.unpause();
        vm.expectRevert(BountyEscrow.ClaimNotPending.selector);
        escrow.finalizeBountyClaim(bounty2);

        vm.prank(funder2);
        escrow.refund(bounty2);
        assertEq(usdc.balanceOf(funder2), 10_000e6);
    }

    function test_High11_Rejects1WeiGriefingAndForfeitsBogusChallengeBond() public {
        uint64 deadline = uint64(block.timestamp + 7 days);
        uint256 minAmt = escrow.MIN_CONTRIBUTION_USDC();

        // 1-wei initialAmount rejected in createBountyWithSig (with valid oracle sig)
        uint256 nonce = nextCreateNonce++;
        uint256 sigExpiry = block.timestamp + 1 hours;
        bytes memory sig = _signCreate(oraclePk, BOUNTY_ID, funder1, deadline, nonce, sigExpiry);
        vm.startPrank(funder1);
        usdc.approve(address(escrow), minAmt);
        vm.expectRevert(
            abi.encodeWithSelector(BountyEscrow.ContributionBelowMinimum.selector, 1, minAmt)
        );
        escrow.createBountyWithSig(BOUNTY_ID, funder1, deadline, 1, nonce, sigExpiry, sig);

        // Valid creation with 100 USDC
        usdc.approve(address(escrow), 100e6);
        escrow.createBountyWithSig(BOUNTY_ID, funder1, deadline, 100e6, nonce, sigExpiry, sig);
        vm.stopPrank();

        // 1-wei and 999_999-wei griefing in fundBounty rejected
        vm.startPrank(stranger);
        usdc.approve(address(escrow), minAmt);
        vm.expectRevert(
            abi.encodeWithSelector(BountyEscrow.ContributionBelowMinimum.selector, 1, minAmt)
        );
        escrow.fundBounty(BOUNTY_ID, 1);

        vm.expectRevert(
            abi.encodeWithSelector(
                BountyEscrow.ContributionBelowMinimum.selector,
                minAmt - 1,
                minAmt
            )
        );
        escrow.fundBounty(BOUNTY_ID, minAmt - 1);
        vm.stopPrank();

        // Bogus challenge forfeits challengeBondUsdc to PR recipients on resolveChallenge(false)
        escrow.setChallengeBondUsdc(15e6);
        assertEq(escrow.challengeBondUsdc(), 15e6);

        address[] memory recipients = new address[](1);
        recipients[0] = winner;
        uint16[] memory bps = new uint16[](1);
        bps[0] = 10_000;
        sigExpiry = block.timestamp + 1 hours;
        bytes memory claimSig = _signClaim(oraclePk, BOUNTY_ID, recipients, bps, 77, 601, sigExpiry);
        escrow.submitBountyClaimWithSig(BOUNTY_ID, recipients, bps, 77, 601, sigExpiry, claimSig);

        vm.startPrank(funder1);
        usdc.approve(address(escrow), 15e6);
        escrow.challengeBountyClaim(BOUNTY_ID);
        vm.stopPrank();

        escrow.resolveChallenge(BOUNTY_ID, false);
        (, , , BountyEscrow.BountyStatus pendingStatus, , ) = escrow.bounties(BOUNTY_ID);
        assertEq(uint8(pendingStatus), uint8(BountyEscrow.BountyStatus.PendingSettlement));
        assertEq(escrow.claimable(winner), 0);

        vm.expectRevert(BountyEscrow.ChallengeWindowOpen.selector);
        escrow.finalizeBountyClaim(BOUNTY_ID);

        vm.warp(block.timestamp + escrow.challengeWindowSeconds());
        escrow.finalizeBountyClaim(BOUNTY_ID);
        assertEq(escrow.claimable(winner), 115e6);
        vm.prank(winner);
        escrow.withdraw();
        assertEq(usdc.balanceOf(winner), 115e6);
        assertEq(usdc.balanceOf(address(escrow)), 0);
    }

    function test_R3SecHigh03_ResolveChallengeFalseAfterExecutableAtSettlesImmediately() public {
        address resolver = makeAddr("resolver");
        escrow.setAuthorizedResolver(resolver, true);

        uint64 deadline = uint64(block.timestamp + 7 days);
        _createBounty(BOUNTY_ID, funder1, deadline, 100e6);

        address[] memory recipients = new address[](1);
        recipients[0] = winner;
        uint16[] memory bps = new uint16[](1);
        bps[0] = 10_000;
        uint256 sigExpiry = block.timestamp + 1 hours;
        bytes memory sig = _signClaim(oraclePk, BOUNTY_ID, recipients, bps, 88, 602, sigExpiry);
        escrow.submitBountyClaimWithSig(BOUNTY_ID, recipients, bps, 88, 602, sigExpiry, sig);

        vm.startPrank(funder1);
        usdc.approve(address(escrow), escrow.challengeBondUsdc());
        escrow.challengeBountyClaim(BOUNTY_ID);
        vm.stopPrank();

        // Warp past executableAt before resolving false -> settles immediately
        vm.warp(block.timestamp + escrow.challengeWindowSeconds() + 1);
        vm.prank(resolver);
        escrow.resolveChallenge(BOUNTY_ID, false);

        (, , , BountyEscrow.BountyStatus status, , ) = escrow.bounties(BOUNTY_ID);
        assertEq(uint8(status), uint8(BountyEscrow.BountyStatus.Claimed));
        assertEq(escrow.claimable(winner), 100e6 + escrow.challengeBondUsdc());
    }

    function test_R2Med09_ChallengeRequiresAtLeastOnePercentOfTotalEscrowed() public {
        uint64 deadline = uint64(block.timestamp + 7 days);
        _createBounty(BOUNTY_ID, funder1, deadline, 499e6);

        // funder2 contributes 1 USDC (total = 500 USDC -> 1% = 5 USDC)
        vm.startPrank(funder2);
        usdc.approve(address(escrow), 20e6);
        escrow.fundBounty(BOUNTY_ID, 1e6);
        vm.stopPrank();

        // funder3 contributes 5 USDC (total = 505 USDC -> 1% ceil = 5.05e6; wait: let's fund 494 + 1 + 5 = 500)
        bytes32 bigBounty = keccak256("big-bounty-500");
        _createBounty(bigBounty, funder1, deadline, 494e6);
        vm.startPrank(funder2);
        usdc.approve(address(escrow), 20e6);
        escrow.fundBounty(bigBounty, 1e6);
        vm.stopPrank();
        vm.startPrank(funder3);
        usdc.approve(address(escrow), 20e6);
        escrow.fundBounty(bigBounty, 5e6);
        vm.stopPrank();

        address[] memory recipients = new address[](1);
        recipients[0] = winner;
        uint16[] memory bps = new uint16[](1);
        bps[0] = 10_000;
        uint256 sigExpiry = block.timestamp + 1 hours;
        bytes memory sig = _signClaim(oraclePk, bigBounty, recipients, bps, 12, 701, sigExpiry);
        escrow.submitBountyClaimWithSig(bigBounty, recipients, bps, 12, 701, sigExpiry, sig);

        // $1 contributor on $500 bounty (< 1% = $5) must revert InsufficientChallengeStake
        vm.startPrank(funder2);
        usdc.approve(address(escrow), escrow.challengeBondUsdc());
        vm.expectRevert(
            abi.encodeWithSelector(BountyEscrow.InsufficientChallengeStake.selector, 1e6, 5e6)
        );
        escrow.challengeBountyClaim(bigBounty);
        vm.stopPrank();

        // $5 contributor on $500 bounty (>= 1%) succeeds
        vm.startPrank(funder3);
        usdc.approve(address(escrow), escrow.challengeBondUsdc());
        escrow.challengeBountyClaim(bigBounty);
        vm.stopPrank();
        assertEq(escrow.claimChallenger(bigBounty), funder3);
    }

    function test_R2High10_BlacklistedChallengerDoesNotBrickResolveOrOwnerCancel() public {
        BlacklistableBountyUSDC blUsdc = new BlacklistableBountyUSDC();
        BountyEscrow blEscrow = new BountyEscrow(address(blUsdc), oracleSigner);

        blUsdc.mint(funder1, 500e6);
        bytes32 b1 = keccak256("bl-resolve");
        bytes32 b2 = keccak256("bl-cancel");
        uint64 deadline = uint64(block.timestamp + 7 days);

        bytes memory createSig1 = _signCreateFor(blEscrow, oraclePk, b1, funder1, deadline, 1, block.timestamp + 1 hours);
        bytes memory createSig2 = _signCreateFor(blEscrow, oraclePk, b2, funder1, deadline, 2, block.timestamp + 1 hours);

        vm.startPrank(funder1);
        blUsdc.approve(address(blEscrow), 500e6);
        blEscrow.createBountyWithSig(b1, funder1, deadline, 100e6, 1, block.timestamp + 1 hours, createSig1);
        blEscrow.createBountyWithSig(b2, funder1, deadline, 100e6, 2, block.timestamp + 1 hours, createSig2);
        vm.stopPrank();

        address[] memory recipients = new address[](1);
        recipients[0] = winner;
        uint16[] memory bps = new uint16[](1);
        bps[0] = 10_000;

        bytes memory cSig1 = _signClaimFor(blEscrow, oraclePk, b1, recipients, bps, 1, 10, block.timestamp + 1 hours);
        bytes memory cSig2 = _signClaimFor(blEscrow, oraclePk, b2, recipients, bps, 2, 11, block.timestamp + 1 hours);
        blEscrow.submitBountyClaimWithSig(b1, recipients, bps, 1, 10, block.timestamp + 1 hours, cSig1);
        blEscrow.submitBountyClaimWithSig(b2, recipients, bps, 2, 11, block.timestamp + 1 hours, cSig2);

        vm.startPrank(funder1);
        blEscrow.challengeBountyClaim(b1);
        blEscrow.challengeBountyClaim(b2);
        vm.stopPrank();

        // Blacklist challenger on USDC before resolveChallenge(true) and ownerCancelPendingClaim
        blUsdc.setBlacklisted(funder1, true);

        blEscrow.resolveChallenge(b1, true);
        blEscrow.ownerCancelPendingClaim(b2);

        assertEq(blEscrow.claimable(funder1), 2 * blEscrow.challengeBondUsdc());

        blUsdc.setBlacklisted(funder1, false);
        vm.prank(funder1);
        blEscrow.withdraw();
        assertEq(blEscrow.claimable(funder1), 0);
    }

    function _signCreateFor(
        BountyEscrow target,
        uint256 signerPk,
        bytes32 bountyId,
        address creator,
        uint64 deadline,
        uint256 nonce,
        uint256 sigExpiry
    ) internal view returns (bytes memory) {
        bytes32 structHash = keccak256(
            abi.encode(target.CREATE_TYPEHASH(), bountyId, creator, deadline, nonce, sigExpiry)
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", target.domainSeparator(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerPk, digest);
        return abi.encodePacked(r, s, v);
    }

    function _signClaimFor(
        BountyEscrow target,
        uint256 signerPk,
        bytes32 bountyId,
        address[] memory recipients,
        uint16[] memory bps,
        uint256 prNumber,
        uint256 nonce,
        uint256 sigExpiry
    ) internal view returns (bytes memory) {
        bytes32 recipientsHash = keccak256(abi.encode(recipients, bps));
        bytes32 structHash = keccak256(
            abi.encode(target.CLAIM_TYPEHASH(), bountyId, recipientsHash, prNumber, nonce, sigExpiry)
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", target.domainSeparator(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerPk, digest);
        return abi.encodePacked(r, s, v);
    }

    function test_R2High09AndLow03_AuthorizedResolverAndSweepExcess() public {
        address resolver = makeAddr("resolver");
        address recovery = makeAddr("recovery");
        escrow.setAuthorizedResolver(resolver, true);

        // Resolver cannot call onlyOwner admin functions
        vm.startPrank(resolver);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, resolver));
        escrow.setOracleSigner(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, resolver));
        escrow.setChallengeWindow(0);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, resolver));
        escrow.setChallengeBondUsdc(1e6);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, resolver));
        escrow.pause();
        vm.stopPrank();

        // Create bounty (100e6 accounted) + accidental 7e6 USDC transfer + stray ERC20
        uint64 deadline = uint64(block.timestamp + 7 days);
        _createBounty(BOUNTY_ID, funder1, deadline, 100e6);
        vm.prank(funder2);
        usdc.transfer(address(escrow), 7e6);

        MockUSDC stray = new MockUSDC();
        stray.mint(address(escrow), 15e6);

        // Stranger cannot sweep
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        escrow.sweepExcess(address(usdc), stranger);

        // Owner sweeps only the 7e6 excess USDC and 15e6 stray token
        escrow.sweepExcess(address(usdc), recovery);
        escrow.sweepExcess(address(stray), recovery);
        assertEq(usdc.balanceOf(recovery), 7e6);
        assertEq(stray.balanceOf(recovery), 15e6);
        assertEq(usdc.balanceOf(address(escrow)), 100e6);
        assertEq(escrow.totalAccountedUsdc(), 100e6);

        vm.expectRevert(BountyEscrow.InsufficientExcess.selector);
        escrow.sweepExcess(address(usdc), recovery);

        // Submit claim, challenge, and have resolver (not owner) resolveChallenge
        address[] memory recipients = new address[](1);
        recipients[0] = winner;
        uint16[] memory bps = new uint16[](1);
        bps[0] = 10_000;
        uint256 sigExpiry = block.timestamp + 1 hours;
        bytes memory sig = _signClaim(oraclePk, BOUNTY_ID, recipients, bps, 42, 801, sigExpiry);
        escrow.submitBountyClaimWithSig(BOUNTY_ID, recipients, bps, 42, 801, sigExpiry, sig);

        vm.startPrank(funder1);
        usdc.approve(address(escrow), escrow.challengeBondUsdc());
        escrow.challengeBountyClaim(BOUNTY_ID);
        vm.stopPrank();

        vm.prank(resolver);
        escrow.resolveChallenge(BOUNTY_ID, true);

        // Re-submit & test resolver calling ownerCancelPendingClaim
        bytes memory sig2 = _signClaim(oraclePk, BOUNTY_ID, recipients, bps, 43, 802, sigExpiry);
        escrow.submitBountyClaimWithSig(BOUNTY_ID, recipients, bps, 43, 802, sigExpiry, sig2);

        vm.prank(resolver);
        escrow.ownerCancelPendingClaim(BOUNTY_ID);

        vm.prank(funder1);
        escrow.refund(BOUNTY_ID);
        vm.prank(funder1);
        escrow.withdraw();
        assertEq(escrow.totalAccountedUsdc(), 0);
        assertEq(usdc.balanceOf(address(escrow)), 0);
    }
}

contract BountyEscrowHandler is Test {
    MockUSDC public immutable usdc;
    BountyEscrow public immutable escrow;
    address public immutable owner;
    uint256 public immutable oraclePk;

    bytes32[] public bountyIds;
    address[] public trackedRecipients;
    mapping(address => bool) public isTrackedRecipient;
    mapping(bytes32 => address[]) internal _bountyContributors;
    mapping(bytes32 => mapping(address => bool)) internal _isBountyContributor;

    uint256 public nextNonce = 1;
    uint256 public totalDeposited;
    uint256 public totalWithdrawn;
    uint256 public totalRefunded;
    uint256 public totalActiveChallengeBonds;

    constructor(MockUSDC usdc_, BountyEscrow escrow_, address owner_, uint256 oraclePk_) {
        usdc = usdc_;
        escrow = escrow_;
        owner = owner_;
        oraclePk = oraclePk_;
    }

    function _trackRecipient(address account) internal {
        if (!isTrackedRecipient[account]) {
            isTrackedRecipient[account] = true;
            trackedRecipients.push(account);
        }
    }

    function _trackContributor(bytes32 bountyId, address contributor) internal {
        if (!_isBountyContributor[bountyId][contributor]) {
            _isBountyContributor[bountyId][contributor] = true;
            _bountyContributors[bountyId].push(contributor);
        }
    }

    function createBounty(uint256 amountSeed, uint160 creatorSeed, uint32 durationSeed) external {
        address creator = address(uint160(bound(creatorSeed, 100, 105)));
        uint256 amount = bound(amountSeed, 1e6, 10_000e6);
        uint64 deadline = uint64(block.timestamp + bound(durationSeed, 1 days, 30 days));
        uint256 nonce = nextNonce++;
        uint256 sigExpiry = block.timestamp + 1 hours;
        bytes32 bountyId = keccak256(abi.encodePacked("inv-bounty", nonce, creator));

        bytes32 structHash = keccak256(
            abi.encode(escrow.CREATE_TYPEHASH(), bountyId, creator, deadline, nonce, sigExpiry)
        );
        bytes32 digest = keccak256(
            abi.encodePacked("\x19\x01", escrow.domainSeparator(), structHash)
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(oraclePk, digest);
        bytes memory sig = abi.encodePacked(r, s, v);

        usdc.mint(creator, amount);
        vm.startPrank(creator);
        usdc.approve(address(escrow), amount);
        escrow.createBountyWithSig(bountyId, creator, deadline, amount, nonce, sigExpiry, sig);
        vm.stopPrank();

        bountyIds.push(bountyId);
        _trackContributor(bountyId, creator);
        totalDeposited += amount;
    }

    function fundBounty(uint256 bountySeed, uint256 amountSeed, uint160 funderSeed) external {
        if (bountyIds.length == 0) return;
        bytes32 bountyId = bountyIds[bountySeed % bountyIds.length];
        (, uint64 deadline, , BountyEscrow.BountyStatus status, , ) = escrow.bounties(bountyId);
        if (status != BountyEscrow.BountyStatus.Open || block.timestamp > deadline) return;

        address funder = address(uint160(bound(funderSeed, 100, 110)));
        uint256 amount = bound(amountSeed, 1e6, 5_000e6);

        usdc.mint(funder, amount);
        vm.startPrank(funder);
        usdc.approve(address(escrow), amount);
        escrow.fundBounty(bountyId, amount);
        vm.stopPrank();

        _trackContributor(bountyId, funder);
        totalDeposited += amount;
    }

    function submitClaim(
        uint256 bountySeed,
        uint160 winnerSeed,
        uint160 coauthorSeed,
        uint16 splitSeed
    ) external {
        if (bountyIds.length == 0) return;
        bytes32 bountyId = bountyIds[bountySeed % bountyIds.length];
        (
            uint256 totalEscrowed,
            uint64 deadline,
            ,
            BountyEscrow.BountyStatus status,
            ,

        ) = escrow.bounties(bountyId);
        if (
            status != BountyEscrow.BountyStatus.Open ||
            totalEscrowed == 0 ||
            block.timestamp > deadline + escrow.CLAIM_GRACE_PERIOD()
        ) {
            return;
        }

        address w = address(uint160(bound(winnerSeed, 200, 205)));
        address c = address(uint160(bound(coauthorSeed, 206, 210)));
        uint16 b0 = uint16(bound(splitSeed, 1, 9_999));
        uint16 b1 = 10_000 - b0;

        address[] memory r = new address[](2);
        r[0] = w;
        r[1] = c;
        uint16[] memory b = new uint16[](2);
        b[0] = b0;
        b[1] = b1;

        uint256 nonce = nextNonce++;
        uint256 sigExpiry = block.timestamp + 1 hours;
        bytes32 recipientsHash = keccak256(abi.encode(r, b));
        bytes32 structHash = keccak256(
            abi.encode(escrow.CLAIM_TYPEHASH(), bountyId, recipientsHash, 1, nonce, sigExpiry)
        );
        bytes32 digest = keccak256(
            abi.encodePacked("\x19\x01", escrow.domainSeparator(), structHash)
        );
        (uint8 v, bytes32 rSig, bytes32 sSig) = vm.sign(oraclePk, digest);

        escrow.submitBountyClaimWithSig(
            bountyId,
            r,
            b,
            1,
            nonce,
            sigExpiry,
            abi.encodePacked(rSig, sSig, v)
        );
        _trackRecipient(w);
        _trackRecipient(c);
    }

    function challengeOrResolveOrFinalize(uint256 bountySeed, uint8 modeSeed) external {
        if (bountyIds.length == 0) return;
        bytes32 bountyId = bountyIds[bountySeed % bountyIds.length];
        (, , , BountyEscrow.BountyStatus status, , ) = escrow.bounties(bountyId);
        if (status != BountyEscrow.BountyStatus.PendingSettlement) return;

        (, , , uint64 executableAt, bool challenged) = escrow.getPendingClaim(bountyId);
        if (challenged) {
            uint256 activeBond = escrow.claimChallengeBond(bountyId);
            address challenger = escrow.claimChallenger(bountyId);
            bool rejectClaim = modeSeed % 2 == 0;
            vm.prank(owner);
            escrow.resolveChallenge(bountyId, rejectClaim);
            totalActiveChallengeBonds -= activeBond;
            totalDeposited += activeBond;
            if (rejectClaim) {
                _trackRecipient(challenger);
            }
            return;
        }

        if (modeSeed % 3 == 0 && block.timestamp < executableAt) {
            address challenger = _bountyContributors[bountyId][0];
            uint256 bond = escrow.challengeBondUsdc();
            usdc.mint(challenger, bond);
            vm.startPrank(challenger);
            usdc.approve(address(escrow), bond);
            escrow.challengeBountyClaim(bountyId);
            vm.stopPrank();
            totalActiveChallengeBonds += bond;
            return;
        }

        if (block.timestamp < executableAt) {
            vm.warp(executableAt);
        }
        escrow.finalizeBountyClaim(bountyId);
    }

    function cancelAndRefund(uint256 bountySeed) external {
        if (bountyIds.length == 0) return;
        bytes32 bountyId = bountyIds[bountySeed % bountyIds.length];
        (
            ,
            ,
            address creator,
            BountyEscrow.BountyStatus status,
            bool prLocked,
            uint256 contributorCount
        ) = escrow.bounties(bountyId);

        if (
            status == BountyEscrow.BountyStatus.Open &&
            !prLocked &&
            contributorCount == 1 &&
            escrow.contributions(bountyId, creator) > 0
        ) {
            vm.prank(creator);
            escrow.cancelBounty(bountyId);
            status = BountyEscrow.BountyStatus.Cancelled;
        }

        if (status == BountyEscrow.BountyStatus.Cancelled) {
            address[] storage contribs = _bountyContributors[bountyId];
            for (uint256 i = 0; i < contribs.length; ++i) {
                uint256 bal = escrow.contributions(bountyId, contribs[i]);
                if (bal > 0) {
                    vm.prank(contribs[i]);
                    escrow.refund(bountyId);
                    totalRefunded += bal;
                }
            }
        }
    }

    function withdrawWinner(uint256 recipientSeed) external {
        if (trackedRecipients.length == 0) return;
        address rec = trackedRecipients[recipientSeed % trackedRecipients.length];
        uint256 bal = escrow.claimable(rec);
        if (bal == 0) return;

        vm.prank(rec);
        escrow.withdraw();
        totalWithdrawn += bal;
    }

    function getBountyCount() external view returns (uint256) {
        return bountyIds.length;
    }

    function getTrackedRecipientCount() external view returns (uint256) {
        return trackedRecipients.length;
    }
}

contract BountyEscrowInvariantTest is Test {
    MockUSDC internal usdc;
    BountyEscrow internal escrow;
    BountyEscrowHandler internal handler;

    uint256 internal constant ORACLE_PK = 0xA11CE;

    function setUp() public {
        usdc = new MockUSDC();
        escrow = new BountyEscrow(address(usdc), vm.addr(ORACLE_PK));
        handler = new BountyEscrowHandler(usdc, escrow, address(this), ORACLE_PK);
        targetContract(address(handler));
    }

    function invariant_ConservationOfEscrowedUsdc() public view {
        uint256 totalEscrowedAcrossOpenAndPending = 0;
        uint256 bountyCount = handler.getBountyCount();
        for (uint256 i = 0; i < bountyCount; ++i) {
            bytes32 bId = handler.bountyIds(i);
            (uint256 totalEscrowed, , , BountyEscrow.BountyStatus status, , ) = escrow.bounties(bId);
            if (
                status == BountyEscrow.BountyStatus.Open ||
                status == BountyEscrow.BountyStatus.PendingSettlement ||
                status == BountyEscrow.BountyStatus.Cancelled
            ) {
                totalEscrowedAcrossOpenAndPending += totalEscrowed;
            }
        }

        uint256 totalClaimable = 0;
        uint256 recCount = handler.getTrackedRecipientCount();
        for (uint256 i = 0; i < recCount; ++i) {
            totalClaimable += escrow.claimable(handler.trackedRecipients(i));
        }

        assertEq(
            usdc.balanceOf(address(escrow)),
            totalEscrowedAcrossOpenAndPending + totalClaimable + handler.totalActiveChallengeBonds()
        );
        assertEq(
            usdc.balanceOf(address(escrow)) + handler.totalWithdrawn() + handler.totalRefunded(),
            handler.totalDeposited() + handler.totalActiveChallengeBonds()
        );
    }
}
