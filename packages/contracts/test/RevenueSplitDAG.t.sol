// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {MockUSDC} from "../src/MockUSDC.sol";
import {RevenueSplitDAG} from "../src/RevenueSplitDAG.sol";
import {ListingAndCurationStake} from "../src/ListingAndCurationStake.sol";

contract MaliciousHookToken is ERC20 {
    RevenueSplitDAG public immutable dag;
    bytes32 public targetProjectId;
    bool public attackOnTransfer;
    bool public attackOnTransferFrom;

    constructor(RevenueSplitDAG dag_) ERC20("Evil", "EVIL") {
        dag = dag_;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function configureAttack(bytes32 projectId, bool onTransfer, bool onTransferFrom) external {
        targetProjectId = projectId;
        attackOnTransfer = onTransfer;
        attackOnTransferFrom = onTransferFrom;
    }

    function transfer(address to, uint256 value) public override returns (bool) {
        if (attackOnTransfer) {
            attackOnTransfer = false;
            dag.withdraw(address(this));
        }
        return super.transfer(to, value);
    }

    function transferFrom(address from, address to, uint256 value) public override returns (bool) {
        if (attackOnTransferFrom) {
            attackOnTransferFrom = false;
            dag.routePayment(targetProjectId, address(this), 1e6, address(0), 0);
        }
        return super.transferFrom(from, to, value);
    }
}

contract FeeOnTransferToken is ERC20 {
    constructor() ERC20("FeeToken", "FEE") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && to != address(0)) {
            uint256 fee = value / 100;
            super._update(from, address(0xdead), fee);
            super._update(from, to, value - fee);
            return;
        }
        super._update(from, to, value);
    }
}

contract DAGHandler is Test {
    RevenueSplitDAG public immutable dag;
    MockUSDC public immutable usdc;
    address public immutable registrar;

    bytes32[] public projectIds;
    address[] public trackedAccounts;
    mapping(address => bool) public isTracked;
    mapping(address => uint256) public withdrawnTotals;
    uint256 public totalRouted;

    constructor(RevenueSplitDAG dag_, MockUSDC usdc_, address registrar_, address rootCreator) {
        dag = dag_;
        usdc = usdc_;
        registrar = registrar_;

        bytes32 rootId = keccak256("root");
        vm.prank(registrar);
        dag.registerProject(rootId, rootCreator, bytes32(0), 0, 500);
        projectIds.push(rootId);
        _track(rootCreator);
    }

    function _track(address account) internal {
        if (account != address(0) && !isTracked[account]) {
            isTracked[account] = true;
            trackedAccounts.push(account);
        }
    }

    function registerChild(uint256 parentSeed, uint160 payoutSeed, uint16 upstreamBps, uint16 minUpstreamBps) external {
        bytes32 parentId = projectIds[parentSeed % projectIds.length];
        (bytes32 rootId, uint16 parentMin, uint8 parentDepth) = dag.getEffectiveNode(parentId);
        if (parentDepth >= dag.MAX_DEPTH()) return;

        (,,,, uint16 rootFloor,,) = dag.nodes(rootId);
        uint16 minRequired = parentMin;
        if (parentDepth + 1 >= 2 && rootFloor > 0) {
            uint16 rootPlusDirect = rootFloor + dag.MIN_DIRECT_PARENT_BPS();
            if (rootPlusDirect > dag.MAX_UPSTREAM_BPS()) {
                rootPlusDirect = dag.MAX_UPSTREAM_BPS();
            }
            if (rootPlusDirect > minRequired) {
                minRequired = rootPlusDirect;
            }
        }

        address payout = address(uint160(bound(payoutSeed, 100, 110)));
        uint16 maxUp = dag.MAX_UPSTREAM_BPS();
        uint16 clampedUpstream = uint16(bound(upstreamBps, minRequired, maxUp));
        uint16 clampedMin = uint16(bound(minUpstreamBps, parentMin, maxUp));
        bytes32 childId = keccak256(abi.encodePacked("child", projectIds.length, payout));

        vm.prank(registrar);
        dag.registerProject(childId, payout, parentId, clampedUpstream, clampedMin);
        projectIds.push(childId);
        _track(payout);
    }

    function rotatePayout(uint256 projectSeed, uint160 newPayoutSeed) external {
        bytes32 projectId = projectIds[projectSeed % projectIds.length];
        (address currentPayout,,,,,,) = dag.nodes(projectId);
        address nextPayout = address(uint160(bound(newPayoutSeed, 100, 115)));

        vm.prank(currentPayout);
        dag.updatePayoutAddress(projectId, nextPayout);
        _track(nextPayout);
    }

    function route(uint256 projectSeed, uint256 amountSeed, uint160 curatorSeed, uint16 curatorBpsSeed) external {
        bytes32 projectId = projectIds[projectSeed % projectIds.length];
        uint256 amount = bound(amountSeed, 1, 50_000e6);
        address curator = curatorSeed % 3 == 0 ? address(0) : address(uint160(bound(curatorSeed, 200, 205)));
        uint16 curatorBps = curator == address(0) ? 0 : uint16(bound(curatorBpsSeed, 0, dag.MAX_CURATOR_BPS()));

        address payer = address(0xBEEF);
        usdc.mint(payer, amount);
        vm.startPrank(payer);
        usdc.approve(address(dag), amount);
        dag.routePayment(projectId, address(usdc), amount, curator, curatorBps);
        vm.stopPrank();

        totalRouted += amount;
        _track(curator);
    }

    function withdrawAccount(uint256 accountSeed) external {
        if (trackedAccounts.length == 0) return;
        address account = trackedAccounts[accountSeed % trackedAccounts.length];
        uint256 bal = dag.claimable(account, address(usdc));
        if (bal == 0) return;

        vm.prank(account);
        dag.withdraw(address(usdc));
        withdrawnTotals[account] += bal;
    }

    function getProjectCount() external view returns (uint256) {
        return projectIds.length;
    }

    function getTrackedAccountCount() external view returns (uint256) {
        return trackedAccounts.length;
    }
}

contract RevenueSplitDAGTest is Test {
    MockUSDC internal usdc;
    RevenueSplitDAG internal dag;
    ListingAndCurationStake internal stakeContract;

    uint256 internal registrarPk = 0xBEEF01;
    address internal registrarSigner;

    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");
    address internal charlie = makeAddr("charlie");
    address internal dave = makeAddr("dave");
    address internal eve = makeAddr("eve");
    address internal frank = makeAddr("frank");
    address internal curator = makeAddr("curator");
    address internal payer = makeAddr("payer");
    address internal attacker = makeAddr("attacker");
    address internal registrar = makeAddr("registrar");
    address internal router = makeAddr("router");

    bytes32 internal constant ID_A = keccak256("iron-hollow");
    bytes32 internal constant ID_B = keccak256("iron-hollow-coop");
    bytes32 internal constant ID_C = keccak256("neon-hollow-2099");

    function setUp() public {
        registrarSigner = vm.addr(registrarPk);
        usdc = new MockUSDC();
        dag = new RevenueSplitDAG();
        stakeContract = new ListingAndCurationStake(address(usdc));

        dag.setRegistrar(registrar, true);
        dag.setRegistrarSigner(registrarSigner);
        dag.setAllowedToken(address(usdc), true);
        dag.setAuthorizedRouter(router, true);

        usdc.mint(payer, 1_000_000e6);
        usdc.mint(curator, 1_000e6);
    }

    function _signRegistration(
        uint256 pk,
        bytes32 projectId,
        address payout,
        bytes32 parentId,
        uint16 upstreamBps,
        uint16 minUpstreamBps,
        uint256 deadline,
        uint256 nonce
    ) internal view returns (bytes memory) {
        bytes32 structHash = keccak256(
            abi.encode(
                dag.REGISTER_TYPEHASH(), projectId, payout, parentId, upstreamBps, minUpstreamBps, deadline, nonce
            )
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", dag.domainSeparator(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    function test_ThreeLevelLineageSplitAndCurator() public {
        vm.prank(registrar);
        dag.registerProject(ID_A, alice, bytes32(0), 0, 1500);

        vm.prank(registrar);
        dag.registerProject(ID_B, bob, ID_A, 3750, 1500);

        vm.prank(registrar);
        dag.registerProject(ID_C, charlie, ID_B, 4000, 1500);

        RevenueSplitDAG.SplitEntry[] memory splits = dag.getFlattenedSplits(ID_C);
        assertEq(splits.length, 3);
        assertEq(splits[0].recipient, charlie);
        assertEq(splits[0].bps, 6000);
        assertEq(splits[1].recipient, bob);
        assertEq(splits[1].bps, 2500);
        assertEq(splits[2].recipient, alice);
        assertEq(splits[2].bps, 1500);

        uint256 amount = 100e6;
        (address[] memory previewRecipients, uint256[] memory previewAmounts) =
            dag.previewSplit(ID_C, amount, curator, 200);
        assertEq(previewRecipients.length, 4);
        assertEq(previewRecipients[0], charlie);
        assertEq(previewAmounts[0], 58_800_000);
        assertEq(previewRecipients[1], bob);
        assertEq(previewAmounts[1], 24_500_000);
        assertEq(previewRecipients[2], alice);
        assertEq(previewAmounts[2], 14_700_000);
        assertEq(previewRecipients[3], curator);
        assertEq(previewAmounts[3], 2_000_000);

        vm.startPrank(payer);
        usdc.approve(address(dag), amount);
        dag.routePayment(ID_C, address(usdc), amount, curator, 200);
        vm.stopPrank();

        assertEq(dag.claimable(charlie, address(usdc)), 58_800_000);
        assertEq(dag.claimable(bob, address(usdc)), 24_500_000);
        assertEq(dag.claimable(alice, address(usdc)), 14_700_000);
        assertEq(dag.claimable(curator, address(usdc)), 2_000_000);

        vm.prank(charlie);
        dag.withdraw(address(usdc));
        assertEq(usdc.balanceOf(charlie), 58_800_000);
        assertEq(dag.claimable(charlie, address(usdc)), 0);

        vm.prank(charlie);
        vm.expectRevert(RevenueSplitDAG.NothingToWithdraw.selector);
        dag.withdraw(address(usdc));
    }

    function test_Prevents2HopZeroingAndPreservesRootFloorAt5Hops() public {
        vm.startPrank(registrar);
        dag.registerProject(ID_A, alice, bytes32(0), 0, 1500);

        // Attempting to lower minUpstreamBps below parent's 1500 reverts (eliminates 2-hop zeroing)
        vm.expectRevert(abi.encodeWithSelector(RevenueSplitDAG.InsufficientMinUpstreamBps.selector, 0, 1500));
        dag.registerProject(ID_B, bob, ID_A, 2000, 0);

        // Valid monotonic 5-hop chain where raw multiplicative root share would decay below 1500 bps
        dag.registerProject(ID_B, bob, ID_A, 2000, 1500);
        dag.registerProject(ID_C, charlie, ID_B, 2000, 1500);
        bytes32 idD = keccak256("fork-4");
        bytes32 idE = keccak256("fork-5");
        bytes32 idF = keccak256("fork-6");
        dag.registerProject(idD, dave, ID_C, 1600, 1500);
        dag.registerProject(idE, eve, idD, 2500, 1500);
        dag.registerProject(idF, frank, idE, 3000, 1500);
        vm.stopPrank();

        RevenueSplitDAG.SplitEntry[] memory splits = dag.getFlattenedSplits(idF);
        uint256 sumBps = 0;
        uint16 rootBps = 0;
        for (uint256 i = 0; i < splits.length; ++i) {
            assertGt(splits[i].bps, 0, "0-bps dust entries must be omitted");
            sumBps += splits[i].bps;
            if (splits[i].recipient == alice) {
                rootBps = splits[i].bps;
            }
        }
        assertEq(sumBps, 10_000);
        assertGe(rootBps, 1500, "Root floor must be preserved at depth 5");
    }

    function test_PreventsProjectIdSquattingAndSupportsRegisterWithSig() public {
        // bytes32(0) rejected
        vm.prank(registrar);
        vm.expectRevert(RevenueSplitDAG.InvalidProjectId.selector);
        dag.registerProject(bytes32(0), alice, bytes32(0), 0, 1000);

        // Self-registration bypass removed: alice cannot register directly without registrar role
        vm.prank(alice);
        vm.expectRevert(RevenueSplitDAG.UnauthorizedRegistrar.selector);
        dag.registerProject(ID_A, alice, bytes32(0), 0, 1000);

        uint256 deadline = block.timestamp + 1 hours;
        bytes memory sig = _signRegistration(registrarPk, ID_A, alice, bytes32(0), 0, 1000, deadline, 42);

        // Wrong signer rejected
        bytes memory badSig = _signRegistration(0xBAD, ID_A, alice, bytes32(0), 0, 1000, deadline, 42);
        vm.prank(alice);
        vm.expectRevert(RevenueSplitDAG.InvalidRegistrarSignature.selector);
        dag.registerProjectWithSig(ID_A, alice, bytes32(0), 0, 1000, deadline, 42, badSig);

        // Valid signature succeeds
        vm.prank(alice);
        dag.registerProjectWithSig(ID_A, alice, bytes32(0), 0, 1000, deadline, 42, sig);

        // Replay nonce reverts
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(RevenueSplitDAG.NonceAlreadyUsed.selector, 42));
        dag.registerProjectWithSig(ID_B, bob, ID_A, 1500, 1000, deadline, 42, sig);
    }

    function test_UpdatePayoutAddressPropagatesDynamically() public {
        vm.startPrank(registrar);
        dag.registerProject(ID_A, alice, bytes32(0), 0, 1500);
        dag.registerProject(ID_B, bob, ID_A, 3000, 1500);
        dag.registerProject(ID_C, charlie, ID_B, 4000, 1500);
        vm.stopPrank();

        vm.prank(attacker);
        vm.expectRevert(RevenueSplitDAG.Unauthorized.selector);
        dag.updatePayoutAddress(ID_A, attacker);

        address aliceV2 = makeAddr("aliceV2");
        vm.prank(alice);
        dag.updatePayoutAddress(ID_A, aliceV2);

        RevenueSplitDAG.SplitEntry[] memory splits = dag.getFlattenedSplits(ID_C);
        bool foundNew = false;
        for (uint256 i = 0; i < splits.length; ++i) {
            assertTrue(splits[i].recipient != alice, "Old payout must not remain");
            if (splits[i].recipient == aliceV2) {
                assertEq(splits[i].bps, 1500);
                foundNew = true;
            }
        }
        assertTrue(foundNew);

        vm.startPrank(payer);
        usdc.approve(address(dag), 100e6);
        dag.routePayment(ID_C, address(usdc), 100e6, address(0), 0);
        vm.stopPrank();

        assertEq(dag.claimable(aliceV2, address(usdc)), 15e6);
        assertEq(dag.claimable(alice, address(usdc)), 0);
    }

    function test_TimelockedArbitrationAttachUpstreamSplitAndCycleCheck() public {
        vm.startPrank(registrar);
        dag.registerProject(ID_A, alice, bytes32(0), 0, 1500);
        dag.registerProject(ID_B, bob, bytes32(0), 0, 500);
        dag.registerProject(ID_C, charlie, ID_B, 2000, 500);
        vm.stopPrank();

        dag.setArbitrationTimelock(48 hours);

        // Direct attach blocked when timelock > 0
        vm.expectRevert(RevenueSplitDAG.TimelockRequired.selector);
        dag.attachUpstreamSplit(ID_B, ID_A, 2000);

        // Cycle rejected: C -> B -> C
        vm.expectRevert(RevenueSplitDAG.CycleDetected.selector);
        dag.scheduleAttachUpstreamSplit(ID_B, ID_C, 2000);

        // Schedule valid attachment B -> A
        dag.scheduleAttachUpstreamSplit(ID_B, ID_A, 2000);

        vm.expectRevert(
            abi.encodeWithSelector(RevenueSplitDAG.TimelockNotElapsed.selector, uint64(block.timestamp + 48 hours))
        );
        dag.executeAttachUpstreamSplit(ID_B);

        vm.warp(block.timestamp + 48 hours);
        dag.executeAttachUpstreamSplit(ID_B);

        RevenueSplitDAG.SplitEntry[] memory splits = dag.getFlattenedSplits(ID_B);
        assertEq(splits.length, 2);
        assertEq(splits[0].recipient, bob);
        assertEq(splits[0].bps, 8000);
        assertEq(splits[1].recipient, alice);
        assertEq(splits[1].bps, 2000);

        (, bytes32 parentId, bytes32 rootId,, uint16 minUp, uint8 depth,) = dag.nodes(ID_B);
        assertEq(parentId, ID_A);
        assertEq(rootId, ID_A);
        assertEq(minUp, 1500);
        assertEq(depth, 1);

        // Descendant C must also have propagated rootId, depth, minUpstreamBps, and Root-Floor splits
        RevenueSplitDAG.SplitEntry[] memory splitsC = dag.getFlattenedSplits(ID_C);
        assertEq(splitsC.length, 3);
        assertEq(splitsC[0].recipient, charlie);
        assertEq(splitsC[0].bps, 8000);
        assertEq(splitsC[1].recipient, bob);
        assertEq(splitsC[1].bps, 500);
        assertEq(splitsC[2].recipient, alice);
        assertEq(splitsC[2].bps, 1500);

        (, bytes32 parentC,,,,,) = dag.nodes(ID_C);
        (bytes32 rootC, uint16 minUpC, uint8 depthC) = dag.getEffectiveNode(ID_C);
        assertEq(parentC, ID_B);
        assertEq(rootC, ID_A);
        assertEq(minUpC, 1500);
        assertEq(depthC, 2);

        vm.startPrank(payer);
        usdc.approve(address(dag), 100e6);
        dag.routePayment(ID_C, address(usdc), 100e6, address(0), 0);
        vm.stopPrank();

        assertEq(dag.claimable(charlie, address(usdc)), 80e6);
        assertEq(dag.claimable(bob, address(usdc)), 5e6);
        assertEq(dag.claimable(alice, address(usdc)), 15e6);

        // Attaching a subtree that would push any descendant past MAX_DEPTH (8) must revert
        bytes32 deepParent = ID_A;
        vm.startPrank(registrar);
        for (uint8 d = 1; d <= 7; ++d) {
            bytes32 nextId = keccak256(abi.encodePacked("deep-attach-", d));
            dag.registerProject(
                nextId, address(uint160(0x3000 + d)), deepParent, d == 1 ? uint16(1500) : uint16(1600), 1500
            );
            deepParent = nextId;
        }
        bytes32 orphanRoot = keccak256("orphan-root");
        bytes32 orphanChild = keccak256("orphan-child");
        dag.registerProject(orphanRoot, dave, bytes32(0), 0, 1500);
        dag.registerProject(orphanChild, eve, orphanRoot, 1500, 1500);
        vm.stopPrank();

        // deepParent is at depth 7; attaching orphanRoot (which has child orphanChild) puts orphanChild at depth 9 > 8
        vm.expectRevert(abi.encodeWithSelector(RevenueSplitDAG.MaxDepthExceeded.selector, 9));
        dag.scheduleAttachUpstreamSplit(orphanRoot, deepParent, 1500);
    }

    function test_CuratorStakeAndSelfReferralAndTokenWhitelistAndFeeOnTransfer() public {
        vm.prank(registrar);
        dag.registerProject(ID_A, alice, bytes32(0), 0, 1000);

        dag.setStakeContract(address(stakeContract));

        // Self-referral reverts
        vm.startPrank(payer);
        usdc.approve(address(dag), 100e6);
        vm.expectRevert(RevenueSplitDAG.SelfReferralNotAllowed.selector);
        dag.routePayment(ID_A, address(usdc), 10e6, payer, 100);

        // Unstaked curator reverts
        vm.expectRevert(RevenueSplitDAG.CuratorNotStaked.selector);
        dag.routePayment(ID_A, address(usdc), 10e6, curator, 100);
        vm.stopPrank();

        // Stake curation and verify referral now works
        vm.startPrank(curator);
        usdc.approve(address(stakeContract), 10e6);
        stakeContract.stakeCuration(ID_A, keccak256("list-1"), 10e6);
        vm.stopPrank();

        vm.prank(payer);
        dag.routePayment(ID_A, address(usdc), 10e6, curator, 100);
        assertEq(dag.claimable(curator, address(usdc)), 100_000);

        // Unlisted token reverts
        FeeOnTransferToken feeToken = new FeeOnTransferToken();
        feeToken.mint(payer, 100e6);
        vm.startPrank(payer);
        feeToken.approve(address(dag), 100e6);
        vm.expectRevert(abi.encodeWithSelector(RevenueSplitDAG.TokenNotAllowed.selector, address(feeToken)));
        dag.routePayment(ID_A, address(feeToken), 10e6, address(0), 0);
        vm.stopPrank();

        // Whitelisting fee-on-transfer token still catches balance-diff mismatch
        dag.setAllowedToken(address(feeToken), true);
        vm.prank(payer);
        vm.expectRevert(RevenueSplitDAG.FeeOnTransferNotSupported.selector);
        dag.routePayment(ID_A, address(feeToken), 10e6, address(0), 0);
    }

    function test_EnforcesMaxUpstream5000AndMaxDepth8() public {
        vm.startPrank(registrar);
        dag.registerProject(ID_A, alice, bytes32(0), 0, 1500);

        vm.expectRevert(abi.encodeWithSelector(RevenueSplitDAG.InvalidBps.selector, 5001));
        dag.registerProject(ID_B, bob, ID_A, 5001, 1500);

        bytes32 parentId = ID_A;
        for (uint8 depth = 1; depth <= 8; ++depth) {
            bytes32 childId = keccak256(abi.encodePacked("depth", depth));
            address payout = address(uint160(0x1000 + depth));
            dag.registerProject(childId, payout, parentId, 2000, 1500);

            RevenueSplitDAG.SplitEntry[] memory splits = dag.getFlattenedSplits(childId);
            assertEq(splits[0].recipient, payout);
            uint256 sumBps = 0;
            for (uint256 i = 0; i < splits.length; ++i) {
                sumBps += splits[i].bps;
            }
            assertEq(sumBps, 10_000);
            parentId = childId;
        }

        bytes32 depth9Id = keccak256("depth-9");
        vm.expectRevert(abi.encodeWithSelector(RevenueSplitDAG.MaxDepthExceeded.selector, 9));
        dag.registerProject(depth9Id, charlie, parentId, 2000, 1500);
        vm.stopPrank();
    }

    function test_CoalescesDuplicateRecipientsAtIndexZero() public {
        vm.startPrank(registrar);
        dag.registerProject(ID_A, alice, bytes32(0), 0, 0);
        dag.registerProject(ID_B, bob, ID_A, 3000, 0);
        dag.registerProject(ID_C, alice, ID_B, 5000, 0);
        vm.stopPrank();

        RevenueSplitDAG.SplitEntry[] memory splits = dag.getFlattenedSplits(ID_C);
        assertEq(splits.length, 2);
        assertEq(splits[0].recipient, alice);
        assertEq(splits[0].bps, 6500);
        assertEq(splits[1].recipient, bob);
        assertEq(splits[1].bps, 3500);
    }

    function test_PreventsWithdrawByUncreditedAccountAndReentrancy() public {
        vm.prank(registrar);
        dag.registerProject(ID_A, alice, bytes32(0), 0, 0);

        vm.startPrank(payer);
        usdc.approve(address(dag), 10e6);
        dag.routePayment(ID_A, address(usdc), 10e6, address(0), 0);
        vm.stopPrank();

        vm.prank(attacker);
        vm.expectRevert(RevenueSplitDAG.NothingToWithdraw.selector);
        dag.withdraw(address(usdc));

        MaliciousHookToken evil = new MaliciousHookToken(dag);
        dag.setAllowedToken(address(evil), true);
        evil.mint(payer, 20e6);

        vm.prank(payer);
        evil.approve(address(dag), 20e6);

        evil.configureAttack(ID_A, false, true);
        vm.prank(payer);
        vm.expectRevert(ReentrancyGuard.ReentrancyGuardReentrantCall.selector);
        dag.routePayment(ID_A, address(evil), 5e6, address(0), 0);

        evil.configureAttack(ID_A, false, false);
        vm.prank(payer);
        dag.routePayment(ID_A, address(evil), 5e6, address(0), 0);

        evil.configureAttack(ID_A, true, false);
        vm.prank(alice);
        vm.expectRevert(ReentrancyGuard.ReentrancyGuardReentrantCall.selector);
        dag.withdraw(address(evil));
    }

    function test_Crit10_OwnerCannotHijackPayoutOrInstantlyReduceArbitrationTimelock() public {
        vm.prank(registrar);
        dag.registerProject(ID_A, alice, bytes32(0), 0, 1500);

        // Contract owner (address(this)) cannot hijack creator's payout address
        vm.expectRevert(RevenueSplitDAG.Unauthorized.selector);
        dag.updatePayoutAddress(ID_A, attacker);

        // Creator (node.payout) can rotate payout address
        address aliceNew = makeAddr("aliceNew");
        vm.prank(alice);
        dag.updatePayoutAddress(ID_A, aliceNew);
        (address currentPayout,,,,,,) = dag.nodes(ID_A);
        assertEq(currentPayout, aliceNew);

        // Increasing timelock 0 -> 48h works immediately
        dag.setArbitrationTimelock(48 hours);
        assertEq(dag.arbitrationTimelockSeconds(), 48 hours);

        // Instant reduction 48h -> 0 reverts
        vm.expectRevert(RevenueSplitDAG.TimelockRequired.selector);
        dag.setArbitrationTimelock(0);

        // Schedule reduction 48h -> 12h, then cancel, then schedule 48h -> 0
        dag.scheduleArbitrationTimelockReduction(12 hours);
        dag.cancelArbitrationTimelockReduction();
        assertFalse(dag.hasPendingArbitrationTimelock());

        uint64 expectedReadyAt = uint64(block.timestamp + 48 hours);
        dag.scheduleArbitrationTimelockReduction(0);
        assertTrue(dag.hasPendingArbitrationTimelock());
        assertEq(dag.arbitrationTimelockChangeAt(), expectedReadyAt);

        // Executing before timelock elapses reverts
        vm.expectRevert(abi.encodeWithSelector(RevenueSplitDAG.TimelockChangeNotReady.selector, expectedReadyAt));
        dag.executeArbitrationTimelockReduction();

        vm.warp(expectedReadyAt);
        dag.executeArbitrationTimelockReduction();
        assertEq(dag.arbitrationTimelockSeconds(), 0);
        assertFalse(dag.hasPendingArbitrationTimelock());
    }

    function testFuzz_ArbitraryDAGAndPaymentAmountsPreserveInvariant(
        uint8 depth,
        uint16 upstreamBps,
        uint16 curatorBps,
        uint256 amount
    ) public {
        uint8 d = uint8(bound(depth, 1, 8));
        uint16 minUpForDepth = d >= 2 ? 1000 + dag.MIN_DIRECT_PARENT_BPS() : 1000;
        uint16 uBps = uint16(bound(upstreamBps, minUpForDepth, 5_000));
        uint16 cBps = uint16(bound(curatorBps, 0, 200));
        uint256 payAmount = bound(amount, 1, 1_000_000e6);

        bytes32 prevId = keccak256("fuzz-0");
        address prevAddr = address(0x5000);
        vm.startPrank(registrar);
        dag.registerProject(prevId, prevAddr, bytes32(0), 0, 1000);

        for (uint8 i = 1; i <= d; ++i) {
            bytes32 nextId = keccak256(abi.encodePacked("fuzz", i));
            address nextAddr = address(uint160(0x5000 + i));
            dag.registerProject(nextId, nextAddr, prevId, uBps, 1000);
            prevId = nextId;
            prevAddr = nextAddr;
        }
        vm.stopPrank();

        RevenueSplitDAG.SplitEntry[] memory splits = dag.getFlattenedSplits(prevId);
        assertEq(splits[0].recipient, prevAddr);
        uint256 sumBps = 0;
        for (uint256 i = 0; i < splits.length; ++i) {
            sumBps += splits[i].bps;
        }
        assertEq(sumBps, 10_000);

        usdc.mint(payer, payAmount);
        vm.startPrank(payer);
        usdc.approve(address(dag), payAmount);
        dag.routePayment(prevId, address(usdc), payAmount, curator, cBps);
        vm.stopPrank();

        uint256 totalClaimable = dag.claimable(curator, address(usdc));
        for (uint256 i = 0; i < splits.length; ++i) {
            totalClaimable += dag.claimable(splits[i].recipient, address(usdc));
        }
        assertEq(totalClaimable, payAmount);
    }

    function test_High14_2HopRootFloorPinningPreservesDirectParentShare() public {
        vm.startPrank(registrar);
        dag.registerProject(ID_A, alice, bytes32(0), 0, 1500);
        dag.registerProject(ID_B, bob, ID_A, 2000, 1500);

        // 2-hop fork attempting upstreamBps == rootFloor (1500) would zero out bob -> rejected
        vm.expectRevert(abi.encodeWithSelector(RevenueSplitDAG.InsufficientUpstreamBps.selector, 1500, 1600));
        dag.registerProject(ID_C, charlie, ID_B, 1500, 1500);

        // Registering at rootFloor + MIN_DIRECT_PARENT_BPS (1600) preserves bob >= 100 bps
        dag.registerProject(ID_C, charlie, ID_B, 1600, 1500);
        vm.stopPrank();

        RevenueSplitDAG.SplitEntry[] memory splits = dag.getFlattenedSplits(ID_C);
        assertEq(splits.length, 3);
        assertEq(splits[0].recipient, charlie);
        assertEq(splits[0].bps, 8400);
        assertEq(splits[1].recipient, bob);
        assertEq(splits[1].bps, 100);
        assertEq(splits[2].recipient, alice);
        assertEq(splits[2].bps, 1500);
    }

    function test_Low01_DirectAttachClearsStalePendingAttachmentAndPreviewSupportsCurator() public {
        vm.startPrank(registrar);
        dag.registerProject(ID_A, alice, bytes32(0), 0, 1500);
        dag.registerProject(ID_B, bob, bytes32(0), 0, 500);
        vm.stopPrank();

        // Schedule attachment while timelock > 0
        dag.setArbitrationTimelock(48 hours);
        dag.scheduleAttachUpstreamSplit(ID_B, ID_A, 2000);
        (,,, bool pendingBefore) = dag.pendingAttachments(ID_B);
        assertTrue(pendingBefore);

        // Reduce timelock to 0 after waiting, then attach directly via attachUpstreamSplit
        dag.scheduleArbitrationTimelockReduction(0);
        vm.warp(block.timestamp + 48 hours);
        dag.executeArbitrationTimelockReduction();

        dag.attachUpstreamSplit(ID_B, ID_A, 2000);
        (bytes32 pendParent, uint16 pendUp, uint64 pendAt, bool pendingAfter) = dag.pendingAttachments(ID_B);
        assertFalse(pendingAfter);
        assertEq(pendParent, bytes32(0));
        assertEq(pendUp, 0);
        assertEq(pendAt, 0);

        vm.expectRevert(RevenueSplitDAG.AttachmentNotPending.selector);
        dag.executeAttachUpstreamSplit(ID_B);

        // Configure stake contract and stake curator on ID_B
        dag.setStakeContract(address(stakeContract));
        vm.startPrank(curator);
        usdc.approve(address(stakeContract), 10e6);
        stakeContract.stakeCuration(ID_B, keccak256("low01-list"), 10e6);
        vm.stopPrank();

        // 4-arg previewSplit must succeed even when called by curator (msg.sender == curator)
        vm.prank(curator);
        (address[] memory recs4, uint256[] memory amts4) = dag.previewSplit(ID_B, 100e6, curator, 200);
        assertEq(recs4.length, 3);
        assertEq(recs4[0], bob);
        assertEq(amts4[0], 78_400_000);
        assertEq(recs4[1], alice);
        assertEq(amts4[1], 19_600_000);
        assertEq(recs4[2], curator);
        assertEq(amts4[2], 2_000_000);

        // 5-arg previewSplit with explicit payer succeeds when called by curator
        vm.prank(curator);
        (address[] memory recs5, uint256[] memory amts5) = dag.previewSplit(ID_B, 100e6, payer, curator, 200);
        assertEq(recs5.length, 3);
        assertEq(amts5[2], 2_000_000);

        // 5-arg previewSplit with payer == address(0) also skips self-referral check
        vm.prank(curator);
        (address[] memory recsZero, uint256[] memory amtsZero) = dag.previewSplit(ID_B, 100e6, address(0), curator, 200);
        assertEq(recsZero.length, 3);
        assertEq(amtsZero[2], 2_000_000);

        // 5-arg previewSplit with explicit self-referring payer reverts
        vm.expectRevert(RevenueSplitDAG.SelfReferralNotAllowed.selector);
        dag.previewSplit(ID_B, 100e6, curator, curator, 200);
    }

    function test_Low02_SweepExcessRecoversAccidentalTokensWithoutTouchingAccountedBalances() public {
        vm.prank(registrar);
        dag.registerProject(ID_A, alice, bytes32(0), 0, 0);

        // Route legitimate 50 USDC payment (accountedBalances[usdc] == 50e6)
        vm.startPrank(payer);
        usdc.approve(address(dag), 50e6);
        dag.routePayment(ID_A, address(usdc), 50e6, address(0), 0);
        vm.stopPrank();
        assertEq(dag.accountedBalances(address(usdc)), 50e6);

        // Nothing to sweep initially
        address recovery = makeAddr("recovery");
        vm.expectRevert(RevenueSplitDAG.InsufficientExcess.selector);
        dag.sweepExcess(address(usdc), recovery);

        // Accidentally transfer 12 USDC and 25 units of another ERC-20 directly to DAG
        MockUSDC strayToken = new MockUSDC();
        strayToken.mint(address(dag), 25e6);
        vm.prank(payer);
        usdc.transfer(address(dag), 12e6);

        // Non-owner cannot sweep
        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, attacker));
        dag.sweepExcess(address(usdc), attacker);

        // Zero addresses rejected
        vm.expectRevert(RevenueSplitDAG.ZeroAddress.selector);
        dag.sweepExcess(address(usdc), address(0));
        vm.expectRevert(RevenueSplitDAG.ZeroAddress.selector);
        dag.sweepExcess(address(0), recovery);

        // Sweep excess USDC leaves accounted 50 USDC intact
        dag.sweepExcess(address(usdc), recovery);
        assertEq(usdc.balanceOf(recovery), 12e6);
        assertEq(usdc.balanceOf(address(dag)), 50e6);
        assertEq(dag.accountedBalances(address(usdc)), 50e6);

        // Re-sweeping USDC reverts with InsufficientExcess
        vm.expectRevert(RevenueSplitDAG.InsufficientExcess.selector);
        dag.sweepExcess(address(usdc), recovery);

        // Sweep non-USDC ERC-20 in full
        dag.sweepExcess(address(strayToken), recovery);
        assertEq(strayToken.balanceOf(recovery), 25e6);
        assertEq(strayToken.balanceOf(address(dag)), 0);

        // Alice can still withdraw her full 50 USDC
        vm.prank(alice);
        dag.withdraw(address(usdc));
        assertEq(usdc.balanceOf(alice), 50e6);
        assertEq(dag.accountedBalances(address(usdc)), 0);
        assertEq(usdc.balanceOf(address(dag)), 0);
    }

    function test_R2High09_ArbitratorRoleAndPermissionlessExecuteAttach() public {
        address arbitrator = makeAddr("arbitrator");
        dag.setArbitrator(arbitrator, true);

        vm.startPrank(registrar);
        dag.registerProject(ID_A, alice, bytes32(0), 0, 1500);
        dag.registerProject(ID_B, bob, bytes32(0), 0, 500);
        vm.stopPrank();

        dag.setArbitrationTimelock(48 hours);

        // Arbitrator cannot call onlyOwner admin functions
        vm.startPrank(arbitrator);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, arbitrator));
        dag.pause();
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, arbitrator));
        dag.setArbitrationTimelock(72 hours);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, arbitrator));
        dag.setRegistrar(attacker, true);

        // Arbitrator can schedule and cancel attachment
        dag.scheduleAttachUpstreamSplit(ID_B, ID_A, 2000);
        dag.cancelAttachUpstreamSplit(ID_B);
        dag.scheduleAttachUpstreamSplit(ID_B, ID_A, 2000);
        vm.stopPrank();

        // Any third party (permissionless) can execute once timelock elapses
        vm.warp(block.timestamp + 48 hours);
        vm.prank(payer);
        dag.executeAttachUpstreamSplit(ID_B);

        (, bytes32 parentId,,,,,) = dag.nodes(ID_B);
        assertEq(parentId, ID_A);
    }
}

contract RevenueSplitDAGInvariantTest is Test {
    MockUSDC internal usdc;
    RevenueSplitDAG internal dag;
    DAGHandler internal handler;

    function setUp() public {
        usdc = new MockUSDC();
        dag = new RevenueSplitDAG();
        address registrar = makeAddr("registrar");
        dag.setRegistrar(registrar, true);
        dag.setAllowedToken(address(usdc), true);
        handler = new DAGHandler(dag, usdc, registrar, makeAddr("invariantRoot"));
        targetContract(address(handler));
    }

    function invariant_ZeroStuckDustAndExactBps() public view {
        uint256 pCount = handler.getProjectCount();
        for (uint256 i = 0; i < pCount; ++i) {
            bytes32 pid = handler.projectIds(i);
            (address payout,,,,, uint8 depth,) = dag.nodes(pid);
            assertLe(depth, dag.MAX_DEPTH());

            RevenueSplitDAG.SplitEntry[] memory splits = dag.getFlattenedSplits(pid);
            assertEq(splits[0].recipient, payout);
            uint256 sumBps = 0;
            for (uint256 j = 0; j < splits.length; ++j) {
                sumBps += splits[j].bps;
                for (uint256 k = j + 1; k < splits.length; ++k) {
                    assertTrue(splits[j].recipient != splits[k].recipient);
                }
            }
            assertEq(sumBps, 10_000);
        }

        uint256 accCount = handler.getTrackedAccountCount();
        uint256 sumClaimable = 0;
        uint256 sumWithdrawn = 0;
        for (uint256 i = 0; i < accCount; ++i) {
            address acc = handler.trackedAccounts(i);
            sumClaimable += dag.claimable(acc, address(usdc));
            sumWithdrawn += handler.withdrawnTotals(acc);
        }

        assertEq(usdc.balanceOf(address(dag)), sumClaimable);
        assertEq(sumClaimable + sumWithdrawn, handler.totalRouted());
    }
}
