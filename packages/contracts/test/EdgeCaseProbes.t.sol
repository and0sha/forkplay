// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {MockUSDC} from "../src/MockUSDC.sol";
import {RevenueSplitDAG} from "../src/RevenueSplitDAG.sol";
import {PatronageVault} from "../src/PatronageVault.sol";
import {BountyEscrow} from "../src/BountyEscrow.sol";
import {ListingAndCurationStake} from "../src/ListingAndCurationStake.sol";

contract EdgeCaseProbesTest is Test {
    MockUSDC internal usdc;
    RevenueSplitDAG internal dag;
    PatronageVault internal vault;
    BountyEscrow internal escrow;
    ListingAndCurationStake internal stakeContract;

    uint256 internal oraclePk = 0xA11CE;
    address internal oracleSigner;

    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");
    address internal charlie = makeAddr("charlie");
    address internal dave = makeAddr("dave");
    address internal eve = makeAddr("eve");
    address internal curator = makeAddr("curator");
    address internal payer = makeAddr("payer");
    address internal attacker = makeAddr("attacker");
    address internal registrar = makeAddr("registrar");
    address internal treasury = makeAddr("treasury");

    uint256 internal nextCreateNonce = 1;

    function setUp() public {
        oracleSigner = vm.addr(oraclePk);
        usdc = new MockUSDC();
        dag = new RevenueSplitDAG();
        vault = new PatronageVault(address(usdc), address(dag), treasury, 0);
        escrow = new BountyEscrow(address(usdc), oracleSigner);
        escrow.setChallengeWindow(0);
        stakeContract = new ListingAndCurationStake(address(usdc));
        stakeContract.setProtocolTreasury(treasury);

        dag.setRegistrar(registrar, true);
        dag.setAllowedToken(address(usdc), true);
        dag.setAuthorizedRouter(address(vault), true);
        dag.setStakeContract(address(stakeContract));

        usdc.mint(payer, 10_000_000e6);
        usdc.mint(alice, 10_000e6);
        usdc.mint(bob, 10_000e6);
        usdc.mint(curator, 10_000e6);
    }

    function _signCreate(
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
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(oraclePk, digest);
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
        bytes memory sig = _signCreate(bountyId, creator, deadline, nonce, sigExpiry);
        vm.startPrank(creator);
        usdc.approve(address(escrow), initialAmount);
        escrow.createBountyWithSig(bountyId, creator, deadline, initialAmount, nonce, sigExpiry, sig);
        vm.stopPrank();
    }

    function _assertPreviewMatchesClaimableDelta(
        bytes32 projectId,
        uint256 amount,
        address curatorAddr,
        uint16 curatorBps,
        address[] memory tracked
    ) internal {
        (address[] memory previewRecipients, uint256[] memory previewAmounts) = dag.previewSplit(
            projectId,
            amount,
            curatorAddr,
            curatorBps
        );

        uint256 previewSum = 0;
        for (uint256 i = 0; i < previewAmounts.length; ++i) {
            previewSum += previewAmounts[i];
        }
        assertEq(previewSum, amount, "previewSum must equal input amount");

        uint256[] memory beforeBal = new uint256[](tracked.length);
        for (uint256 i = 0; i < tracked.length; ++i) {
            beforeBal[i] = dag.claimable(tracked[i], address(usdc));
        }

        vm.startPrank(payer);
        usdc.approve(address(dag), amount);
        dag.routePayment(projectId, address(usdc), amount, curatorAddr, curatorBps);
        vm.stopPrank();

        for (uint256 i = 0; i < tracked.length; ++i) {
            uint256 actualDelta = dag.claimable(tracked[i], address(usdc)) - beforeBal[i];
            uint256 expectedDelta = 0;
            for (uint256 j = 0; j < previewRecipients.length; ++j) {
                if (previewRecipients[j] == tracked[i]) {
                    expectedDelta += previewAmounts[j];
                }
            }
            assertEq(actualDelta, expectedDelta, "previewSplit must match claimable delta");
        }
    }

    function test_RevenueSplitDAG_Depth8TinyPrimesAndPreviewEquivalence() public {
        address[] memory tracked = new address[](10);
        bytes32 parentId = bytes32(0);
        bytes32 leafId = bytes32(0);

        vm.startPrank(registrar);
        for (uint8 depth = 0; depth <= 8; ++depth) {
            bytes32 id = keccak256(abi.encodePacked("chain-depth-", depth));
            address payout = address(uint160(0x7000 + depth));
            tracked[depth] = payout;

            dag.registerProject(id, payout, parentId, depth == 0 ? 0 : uint16(3333), 1000);
            parentId = id;
            leafId = id;
        }
        vm.stopPrank();
        tracked[9] = curator;

        vm.startPrank(curator);
        usdc.approve(address(stakeContract), 10e6);
        stakeContract.stakeCuration(leafId, keccak256("depth-list"), 10e6);
        vm.stopPrank();

        uint256[4] memory tinyPrimes = [uint256(1), uint256(7), uint256(13), uint256(997)];
        for (uint256 i = 0; i < tinyPrimes.length; ++i) {
            _assertPreviewMatchesClaimableDelta(leafId, tinyPrimes[i], curator, 200, tracked);
            _assertPreviewMatchesClaimableDelta(leafId, tinyPrimes[i], address(0), 200, tracked);
        }

        assertEq(dag.claimable(address(0), address(usdc)), 0);

        uint256 totalWithdrawn = 0;
        for (uint256 i = 0; i < tracked.length; ++i) {
            uint256 bal = dag.claimable(tracked[i], address(usdc));
            if (bal > 0) {
                uint256 beforeBal = usdc.balanceOf(tracked[i]);
                vm.prank(tracked[i]);
                dag.withdraw(address(usdc));
                assertEq(usdc.balanceOf(tracked[i]) - beforeBal, bal);
                totalWithdrawn += bal;
            }
        }
        assertEq(totalWithdrawn, 2 * (1 + 7 + 13 + 997));
        assertEq(usdc.balanceOf(address(dag)), 0);
    }

    function test_RevenueSplitDAG_DuplicateAncestorNonAdjacentAndCuratorOverlap() public {
        bytes32 idA = keccak256("dup-A");
        bytes32 idB = keccak256("dup-B");
        bytes32 idC = keccak256("dup-C");
        bytes32 idD = keccak256("dup-D");
        bytes32 idE = keccak256("dup-E");

        // A(alice) -> B(bob) -> C(charlie) -> D(alice) -> E(eve)
        vm.startPrank(registrar);
        dag.registerProject(idA, alice, bytes32(0), 0, 0);
        dag.registerProject(idB, bob, idA, 3000, 0);
        dag.registerProject(idC, charlie, idB, 4000, 0);
        dag.registerProject(idD, alice, idC, 5000, 0);
        dag.registerProject(idE, eve, idD, 2500, 0);
        vm.stopPrank();

        RevenueSplitDAG.SplitEntry[] memory splits = dag.getFlattenedSplits(idE);
        assertEq(splits[0].recipient, eve);

        uint256 sumBps = 0;
        for (uint256 i = 0; i < splits.length; ++i) {
            sumBps += splits[i].bps;
            for (uint256 j = i + 1; j < splits.length; ++j) {
                assertTrue(splits[i].recipient != splits[j].recipient, "duplicate recipient found");
            }
        }
        assertEq(sumBps, 10_000);

        usdc.mint(eve, 10e6);
        vm.startPrank(eve);
        usdc.approve(address(stakeContract), 10e6);
        stakeContract.stakeCuration(idE, keccak256("eve-list"), 10e6);
        vm.stopPrank();

        vm.startPrank(alice);
        usdc.approve(address(stakeContract), 10e6);
        stakeContract.stakeCuration(idE, keccak256("alice-list"), 10e6);
        vm.stopPrank();

        address[] memory tracked = new address[](4);
        tracked[0] = alice;
        tracked[1] = bob;
        tracked[2] = charlie;
        tracked[3] = eve;

        _assertPreviewMatchesClaimableDelta(idE, 13, eve, 200, tracked);
        _assertPreviewMatchesClaimableDelta(idE, 100e6, alice, 150, tracked);
    }

    function test_RevenueSplitDAG_SquattingAndCuratorBpsGuards() public {
        bytes32 idA = keccak256("squat-A");

        vm.prank(attacker);
        vm.expectRevert(RevenueSplitDAG.UnauthorizedRegistrar.selector);
        dag.registerProject(idA, alice, bytes32(0), 0, 1000);

        dag.setRegistrar(registrar, false);
        vm.prank(registrar);
        vm.expectRevert(RevenueSplitDAG.UnauthorizedRegistrar.selector);
        dag.registerProject(idA, alice, bytes32(0), 0, 1000);

        vm.expectRevert(RevenueSplitDAG.ZeroAddress.selector);
        dag.setRegistrar(address(0), true);

        dag.setRegistrar(registrar, true);
        vm.prank(registrar);
        dag.registerProject(idA, alice, bytes32(0), 0, 1000);

        vm.expectRevert(abi.encodeWithSelector(RevenueSplitDAG.CuratorBpsTooHigh.selector, 201));
        dag.previewSplit(idA, 100e6, curator, 201);

        vm.expectRevert(abi.encodeWithSelector(RevenueSplitDAG.CuratorBpsTooHigh.selector, 201));
        dag.previewSplit(idA, 100e6, address(0), 201);

        vm.startPrank(payer);
        usdc.approve(address(dag), 100e6);
        vm.expectRevert(abi.encodeWithSelector(RevenueSplitDAG.CuratorBpsTooHigh.selector, 201));
        dag.routePayment(idA, address(usdc), 100e6, curator, 201);

        vm.expectRevert(abi.encodeWithSelector(RevenueSplitDAG.CuratorBpsTooHigh.selector, 201));
        dag.routePayment(idA, address(usdc), 100e6, address(0), 201);
        vm.stopPrank();
    }

    function _signClaimForDomain(
        uint256 signerPk,
        bytes32 domainSeparator,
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
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", domainSeparator, structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerPk, digest);
        return abi.encodePacked(r, s, v);
    }

    function test_BountyEscrow_ExactDeadlineBoundaryAndPartialRefundVsClaim() public {
        bytes32 bountyA = keccak256("org/repo#1");
        bytes32 bountyB = keccak256("org/repo#2");
        uint64 deadline = uint64(block.timestamp + 1 days);

        _createBounty(bountyA, alice, deadline, 200e6);
        _createBounty(bountyB, alice, deadline, 200e6);

        vm.startPrank(bob);
        usdc.approve(address(escrow), 100e6);
        escrow.fundBounty(bountyB, 100e6);
        vm.stopPrank();

        address[] memory recipients = new address[](1);
        recipients[0] = charlie;
        uint16[] memory bps = new uint16[](1);
        bps[0] = 10_000;

        // Claiming at exact deadline succeeds
        vm.warp(deadline);
        uint256 sigExpiry = block.timestamp + 1 hours;
        bytes memory sigAtDeadline = _signClaimForDomain(
            oraclePk,
            escrow.domainSeparator(),
            bountyA,
            recipients,
            bps,
            10,
            1001,
            sigExpiry
        );
        escrow.submitBountyClaimWithSig(
            bountyA,
            recipients,
            bps,
            10,
            1001,
            sigExpiry,
            sigAtDeadline
        );
        vm.prank(charlie);
        escrow.withdraw();
        assertEq(usdc.balanceOf(charlie), 200e6);

        // Claiming after deadline + CLAIM_GRACE_PERIOD reverts, and partial refund cannot race with claim
        vm.warp(deadline + escrow.CLAIM_GRACE_PERIOD() + 1);
        vm.prank(alice);
        escrow.refund(bountyB);

        uint256 lateSigExpiry = sigExpiry + escrow.CLAIM_GRACE_PERIOD() + 1;
        bytes memory sigAfterDeadline = _signClaimForDomain(
            oraclePk,
            escrow.domainSeparator(),
            bountyB,
            recipients,
            bps,
            11,
            1002,
            lateSigExpiry
        );
        vm.expectRevert(BountyEscrow.BountyExpired.selector);
        escrow.submitBountyClaimWithSig(
            bountyB,
            recipients,
            bps,
            11,
            1002,
            lateSigExpiry,
            sigAfterDeadline
        );

        vm.prank(bob);
        escrow.refund(bountyB);
        assertEq(usdc.balanceOf(bob), 10_000e6);
    }

    function test_BountyEscrow_CoauthorValidationAndEip712DomainReplay() public {
        bytes32 bountyId = keccak256("org/repo#3");
        uint64 deadline = uint64(block.timestamp + 2 days);

        _createBounty(bountyId, alice, deadline, 100e6);

        uint256 sigExpiry = block.timestamp + 1 hours;

        // 1. Zero co-author address
        address[] memory zeroRecipients = new address[](2);
        zeroRecipients[0] = charlie;
        zeroRecipients[1] = address(0);
        uint16[] memory split5050 = new uint16[](2);
        split5050[0] = 5000;
        split5050[1] = 5000;

        bytes memory zeroSig = _signClaimForDomain(
            oraclePk,
            escrow.domainSeparator(),
            bountyId,
            zeroRecipients,
            split5050,
            20,
            2001,
            sigExpiry
        );
        vm.expectRevert(BountyEscrow.ZeroAddress.selector);
        escrow.submitBountyClaimWithSig(
            bountyId,
            zeroRecipients,
            split5050,
            20,
            2001,
            sigExpiry,
            zeroSig
        );

        // 2. Co-author BPS > 10000
        address[] memory twoRecipients = new address[](2);
        twoRecipients[0] = charlie;
        twoRecipients[1] = dave;
        uint16[] memory overBps = new uint16[](2);
        overBps[0] = 6000;
        overBps[1] = 4001;

        bytes memory overSig = _signClaimForDomain(
            oraclePk,
            escrow.domainSeparator(),
            bountyId,
            twoRecipients,
            overBps,
            20,
            2002,
            sigExpiry
        );
        vm.expectRevert(abi.encodeWithSelector(BountyEscrow.InvalidBpsSum.selector, 10001));
        escrow.submitBountyClaimWithSig(bountyId, twoRecipients, overBps, 20, 2002, sigExpiry, overSig);

        // 3. Wrong verifyingContract domain separator
        BountyEscrow otherEscrow = new BountyEscrow(address(usdc), oracleSigner);
        bytes memory wrongContractSig = _signClaimForDomain(
            oraclePk,
            otherEscrow.domainSeparator(),
            bountyId,
            twoRecipients,
            split5050,
            20,
            2003,
            sigExpiry
        );
        vm.expectRevert(BountyEscrow.InvalidOracleSignature.selector);
        escrow.submitBountyClaimWithSig(
            bountyId,
            twoRecipients,
            split5050,
            20,
            2003,
            sigExpiry,
            wrongContractSig
        );

        // 4. Wrong chainId
        bytes32 wrongChainDomain = keccak256(
            abi.encode(
                keccak256(
                    "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"
                ),
                keccak256(bytes("ForkPlayBountyEscrow")),
                keccak256(bytes("1")),
                uint256(999999),
                address(escrow)
            )
        );
        assertTrue(wrongChainDomain != escrow.domainSeparator(), "domain must differ");

        bytes memory wrongChainSig = _signClaimForDomain(
            oraclePk,
            wrongChainDomain,
            bountyId,
            twoRecipients,
            split5050,
            20,
            2004,
            sigExpiry
        );
        vm.expectRevert(BountyEscrow.InvalidOracleSignature.selector);
        escrow.submitBountyClaimWithSig(
            bountyId,
            twoRecipients,
            split5050,
            20,
            2004,
            sigExpiry,
            wrongChainSig
        );

        // 5. Duplicate co-author addresses still pay exact total without dust loss
        address[] memory dupRecipients = new address[](2);
        dupRecipients[0] = charlie;
        dupRecipients[1] = charlie;
        uint16[] memory dupBps = new uint16[](2);
        dupBps[0] = 3333;
        dupBps[1] = 6667;

        bytes memory dupSig = _signClaimForDomain(
            oraclePk,
            escrow.domainSeparator(),
            bountyId,
            dupRecipients,
            dupBps,
            20,
            2005,
            sigExpiry
        );
        escrow.submitBountyClaimWithSig(bountyId, dupRecipients, dupBps, 20, 2005, sigExpiry, dupSig);
        vm.prank(charlie);
        escrow.withdraw();
        assertEq(usdc.balanceOf(charlie), 100e6);
        assertEq(usdc.balanceOf(address(escrow)), 0);
    }

    function test_ListingAndCurationStake_DoubleStakeAndSlashGuards() public {
        bytes32 projectId = keccak256("edge-project");
        bytes32 salt = keccak256("edge-stake");

        vm.startPrank(curator);
        usdc.approve(address(stakeContract), 500e6);
        bytes32 stakeId = stakeContract.stakeCuration(projectId, salt, 50e6);

        // Double stake with same salt by same curator reverts
        vm.expectRevert(ListingAndCurationStake.StakeAlreadyActive.selector);
        stakeContract.stakeCuration(projectId, salt, 25e6);
        vm.stopPrank();

        // Different curator cannot overwrite curator's stakeId (each gets own derived stakeId)
        usdc.mint(bob, 100e6);
        vm.startPrank(bob);
        usdc.approve(address(stakeContract), 100e6);
        bytes32 bobStakeId = stakeContract.stakeCuration(projectId, salt, 25e6);
        vm.stopPrank();
        assertTrue(bobStakeId != stakeId);

        // Lock prevents unstake request
        stakeContract.setCurationLock(stakeId, true);
        vm.prank(curator);
        vm.expectRevert(ListingAndCurationStake.StakeLocked.selector);
        stakeContract.requestUnstakeCuration(stakeId);

        // Invalid slashBps > 10000 reverts
        vm.expectRevert(
            abi.encodeWithSelector(ListingAndCurationStake.InvalidSlashBps.selector, 10001)
        );
        stakeContract.slashCuration(stakeId, 10001, treasury);

        // Listing bond: double post reverts, post after slash reverts without clearSlashedBond
        vm.startPrank(alice);
        usdc.approve(address(stakeContract), 100e6);
        stakeContract.postListingBond(projectId, 10e6);

        vm.expectRevert(ListingAndCurationStake.BondAlreadyActive.selector);
        stakeContract.postListingBond(projectId, 10e6);
        vm.stopPrank();

        stakeContract.slashListingBond(projectId, treasury);

        vm.prank(alice);
        vm.expectRevert(ListingAndCurationStake.BondSlashed.selector);
        stakeContract.postListingBond(projectId, 10e6);
    }

    function test_RevenueSplitDAG_Prime8HopDifferentialParity() public {
        uint16[9] memory ups = [
            uint16(0),
            uint16(1501),
            uint16(2333),
            uint16(3777),
            uint16(4999),
            uint16(1600),
            uint16(2777),
            uint16(3333),
            uint16(1999)
        ];

        bytes32 parentId = bytes32(0);
        bytes32 leafId = bytes32(0);
        vm.startPrank(registrar);
        for (uint8 i = 0; i <= 8; ++i) {
            bytes32 id = keccak256(abi.encodePacked("prime-8hop-", i));
            address payout = address(uint160(0x1000 + i));
            dag.registerProject(id, payout, parentId, ups[i], 1500);
            parentId = id;
            leafId = id;
        }
        vm.stopPrank();

        RevenueSplitDAG.SplitEntry[] memory splits = dag.getFlattenedSplits(leafId);
        assertEq(splits.length, 5);
        assertEq(splits[0].recipient, address(0x1008));
        assertEq(splits[0].bps, 8002);
        assertEq(splits[1].recipient, address(0x1007));
        assertEq(splits[1].bps, 413);
        assertEq(splits[2].recipient, address(0x1006));
        assertEq(splits[2].bps, 73);
        assertEq(splits[3].recipient, address(0x1005));
        assertEq(splits[3].bps, 12);
        assertEq(splits[4].recipient, address(0x1000));
        assertEq(splits[4].bps, 1500);

        vm.startPrank(curator);
        usdc.approve(address(stakeContract), 10e6);
        stakeContract.stakeCuration(leafId, keccak256("prime-list"), 10e6);
        vm.stopPrank();

        vm.prank(payer);
        (address[] memory recs, uint256[] memory amts) = dag.previewSplit(leafId, 997, curator, 175);
        assertEq(recs.length, 6);
        assertEq(recs[0], address(0x1008));
        assertEq(amts[0], 785);
        assertEq(recs[1], address(0x1007));
        assertEq(amts[1], 40);
        assertEq(recs[2], address(0x1006));
        assertEq(amts[2], 7);
        assertEq(recs[3], address(0x1005));
        assertEq(amts[3], 1);
        assertEq(recs[4], address(0x1000));
        assertEq(amts[4], 147);
        assertEq(recs[5], curator);
        assertEq(amts[5], 17);
    }

    function test_RevenueSplitDAG_AttachSubtreePropagatesDescendantsAndChecksMaxDepth() public {
        bytes32 idA = keccak256("sub-A");
        bytes32 idB = keccak256("sub-B");
        bytes32 idC = keccak256("sub-C");
        bytes32 idD = keccak256("sub-D");

        vm.startPrank(registrar);
        dag.registerProject(idA, alice, bytes32(0), 0, 1500);
        // Independent subtree B -> C -> D with lower minUpstreamBps=500
        dag.registerProject(idB, bob, bytes32(0), 0, 500);
        dag.registerProject(idC, charlie, idB, 3000, 500);
        dag.registerProject(idD, dave, idC, 2000, 500);
        vm.stopPrank();

        // Attach subtree root B under A at 2000 bps
        dag.attachUpstreamSplit(idB, idA, 2000);

        (, bytes32 bParent, bytes32 bRoot, uint16 bUp, uint16 bMin, uint8 bDepth, ) = dag.nodes(idB);
        (, , , uint16 cUp, , , ) = dag.nodes(idC);
        (, , , uint16 dUp, , , ) = dag.nodes(idD);
        (bytes32 cRoot, uint16 cMin, uint8 cDepth) = dag.getEffectiveNode(idC);
        (bytes32 dRoot, uint16 dMin, uint8 dDepth) = dag.getEffectiveNode(idD);

        assertEq(bParent, idA);
        assertEq(bRoot, idA);
        assertEq(cRoot, idA);
        assertEq(dRoot, idA);
        assertEq(bDepth, 1);
        assertEq(cDepth, 2);
        assertEq(dDepth, 3);
        assertEq(bUp, 2000);
        assertEq(bMin, 1500);
        assertEq(cMin, 1500);
        assertEq(dMin, 1500);
        // C had 3000 >= 1600 and D had 2000 >= 1600, preserved
        assertEq(cUp, 3000);
        assertEq(dUp, 2000);

        // D's flattened splits must now preserve A's 1500 bps root floor
        RevenueSplitDAG.SplitEntry[] memory dSplits = dag.getFlattenedSplits(idD);
        uint16 aliceBps = 0;
        uint256 sumBps = 0;
        for (uint256 i = 0; i < dSplits.length; ++i) {
            sumBps += dSplits[i].bps;
            if (dSplits[i].recipient == alice) {
                aliceBps = dSplits[i].bps;
            }
        }
        assertEq(sumBps, 10_000);
        assertEq(aliceBps, 1500);

        // Attempting to attach B (which has a 2-hop subtree C -> D) under a depth-7 node P7
        // would push D to depth 10 > MAX_DEPTH (8) and must revert
        bytes32 pPrev = bytes32(0);
        vm.startPrank(registrar);
        for (uint8 i = 0; i <= 7; ++i) {
            bytes32 pId = keccak256(abi.encodePacked("deep-p-", i));
            uint16 up = i == 0 ? 0 : (i == 1 ? uint16(1500) : uint16(1600));
            dag.registerProject(pId, address(uint160(0x8000 + i)), pPrev, up, 1500);
            pPrev = pId;
        }
        vm.stopPrank();

        vm.expectRevert(abi.encodeWithSelector(RevenueSplitDAG.MaxDepthExceeded.selector, 10));
        dag.attachUpstreamSplit(idB, pPrev, 2000);
    }

    function test_High12_WideFanoutAttachSubtreeGasBounded() public {
        bytes32 rootA = keccak256("wide-root-A");
        bytes32 wideB = keccak256("wide-parent-B");

        vm.startPrank(registrar);
        dag.registerProject(rootA, alice, bytes32(0), 0, 1500);
        dag.registerProject(wideB, bob, bytes32(0), 0, 500);

        bytes32 lastChild;
        for (uint256 i = 0; i < 220; ++i) {
            bytes32 childId = keccak256(abi.encodePacked("wide-child-", i));
            dag.registerProject(childId, address(uint160(0x9000 + i)), wideB, 2000, 500);
            lastChild = childId;
        }
        bytes32 grandChild = keccak256("wide-grandchild");
        dag.registerProject(grandChild, charlie, lastChild, 2500, 500);
        vm.stopPrank();

        assertEq(dag.subtreeDepth(wideB), 2);

        uint256 gasBefore = gasleft();
        dag.attachUpstreamSplit(wideB, rootA, 2000);
        uint256 gasUsed = gasBefore - gasleft();

        // Must be O(MAX_DEPTH), well below block gas limit even with 220+ children
        assertLt(gasUsed, 500_000);

        (bytes32 effRoot, uint16 effMin, uint8 effDepth) = dag.getEffectiveNode(grandChild);
        assertEq(effRoot, rootA);
        assertEq(effMin, 1500);
        assertEq(effDepth, 3);

        RevenueSplitDAG.SplitEntry[] memory gcSplits = dag.getFlattenedSplits(grandChild);
        uint16 aliceBps = 0;
        for (uint256 i = 0; i < gcSplits.length; ++i) {
            if (gcSplits[i].recipient == alice) {
                aliceBps = gcSplits[i].bps;
            }
        }
        assertEq(aliceBps, 1500);
    }

    function test_Crit10_Ownable2StepGovernanceTransferAcrossAllContracts() public {
        address govTimelock = makeAddr("govTimelock");

        dag.transferOwnership(govTimelock);
        vault.transferOwnership(govTimelock);
        escrow.transferOwnership(govTimelock);
        stakeContract.transferOwnership(govTimelock);

        // Before acceptance, old owner remains owner and pendingOwner is govTimelock
        assertEq(dag.owner(), address(this));
        assertEq(dag.pendingOwner(), govTimelock);
        assertEq(vault.pendingOwner(), govTimelock);
        assertEq(escrow.pendingOwner(), govTimelock);
        assertEq(stakeContract.pendingOwner(), govTimelock);

        // Stranger cannot accept ownership
        vm.startPrank(attacker);
        vm.expectRevert();
        dag.acceptOwnership();
        vm.stopPrank();

        // Governance timelock accepts ownership on all 4 contracts
        vm.startPrank(govTimelock);
        dag.acceptOwnership();
        vault.acceptOwnership();
        escrow.acceptOwnership();
        stakeContract.acceptOwnership();
        vm.stopPrank();

        assertEq(dag.owner(), govTimelock);
        assertEq(vault.owner(), govTimelock);
        assertEq(escrow.owner(), govTimelock);
        assertEq(stakeContract.owner(), govTimelock);

        // Previous deployer/owner can no longer call onlyOwner functions
        vm.expectRevert();
        dag.setArbitrationTimelock(48 hours);
        vm.expectRevert();
        vault.setQuoteSigner(attacker);
        vm.expectRevert();
        escrow.setOracleSigner(attacker);
        vm.expectRevert();
        stakeContract.setAuthorizedLocker(attacker, true);
    }
}
