// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";

interface IListingAndCurationStake {
    function hasActiveCurationStake(address curator, bytes32 projectId) external view returns (bool);
}

/**
 * @title RevenueSplitDAG
 * @notice Gas-bounded hierarchical revenue-sharing DAG with monotonic root-floor preservation,
 *         dynamic payout rotation propagation, EIP-712 registrar signing, timelocked arbitration,
 *         token whitelist, and pull withdrawals.
 */
contract RevenueSplitDAG is EIP712, Ownable2Step, Pausable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint16 public constant TOTAL_BPS = 10_000;
    uint8 public constant MAX_DEPTH = 8;
    uint16 public constant MAX_CURATOR_BPS = 200;
    uint16 public constant MAX_UPSTREAM_BPS = 5_000;
    uint16 public constant MIN_DIRECT_PARENT_BPS = 100;
    uint256 public constant MAX_ARBITRATION_TIMELOCK = 14 days;

    bytes32 public constant REGISTER_TYPEHASH = keccak256(
        "ProjectRegistration(bytes32 projectId,address payout,bytes32 parentId,uint16 upstreamBps,uint16 minUpstreamBps,uint256 deadline,uint256 nonce)"
    );

    struct ProjectNode {
        address payout;
        bytes32 parentId;
        bytes32 rootId;
        uint16 upstreamBps;
        uint16 minUpstreamBps;
        uint8 depth;
        bool registered;
    }

    struct InternalSplit {
        bytes32 projectId;
        uint16 bps;
    }

    struct SplitEntry {
        address recipient;
        uint16 bps;
    }

    struct PendingUpstreamAttach {
        bytes32 parentId;
        uint16 upstreamBps;
        uint64 executeAfter;
        bool pending;
    }

    mapping(bytes32 => ProjectNode) public nodes;
    mapping(bytes32 => uint8) public subtreeDepth;
    mapping(bytes32 => mapping(uint8 => uint256)) private _childSubtreeDepthCounts;
    mapping(address => mapping(address => uint256)) public claimable;
    mapping(address => uint256) public accountedBalances;

    mapping(address => bool) public authorizedRegistrars;
    mapping(address => bool) public authorizedArbitrators;
    mapping(address => bool) public authorizedRouters;
    mapping(address => bool) public allowedTokens;
    mapping(uint256 => bool) public usedRegistrationNonces;
    mapping(bytes32 => PendingUpstreamAttach) public pendingAttachments;

    address public registrarSigner;
    IListingAndCurationStake public stakeContract;
    uint256 public arbitrationTimelockSeconds;
    uint256 public pendingArbitrationTimelock;
    uint64 public arbitrationTimelockChangeAt;
    bool public hasPendingArbitrationTimelock;

    error ZeroAddress();
    error InvalidProjectId();
    error UnauthorizedRegistrar();
    error UnauthorizedRouter();
    error Unauthorized();
    error ProjectAlreadyRegistered(bytes32 projectId);
    error ProjectNotFound(bytes32 projectId);
    error ParentNotFound(bytes32 parentId);
    error MaxDepthExceeded(uint8 depth);
    error InvalidBps(uint16 bps);
    error InsufficientUpstreamBps(uint16 provided, uint16 required);
    error InsufficientMinUpstreamBps(uint16 provided, uint16 required);
    error CuratorBpsTooHigh(uint16 bps);
    error ZeroAmount();
    error NothingToWithdraw();
    error InsufficientExcess();
    error SignatureExpired();
    error NonceAlreadyUsed(uint256 nonce);
    error InvalidRegistrarSignature();
    error TokenNotAllowed(address token);
    error FeeOnTransferNotSupported();
    error InsufficientReceivedAmount();
    error SelfReferralNotAllowed();
    error CuratorNotStaked();
    error CycleDetected();
    error InvalidTimelock(uint256 delay);
    error TimelockRequired();
    error AttachmentNotPending();
    error TimelockNotElapsed(uint64 executeAfter);
    error NoPendingTimelockChange();
    error TimelockChangeNotReady(uint64 executeAfter);

    event RegistrarUpdated(address indexed registrar, bool allowed);
    event ArbitratorUpdated(address indexed arbitrator, bool allowed);
    event RegistrarSignerUpdated(address indexed oldSigner, address indexed newSigner);
    event AuthorizedRouterUpdated(address indexed router, bool allowed);
    event AllowedTokenUpdated(address indexed token, bool allowed);
    event StakeContractUpdated(address indexed oldContract, address indexed newContract);
    event ArbitrationTimelockUpdated(uint256 oldDelay, uint256 newDelay);
    event ArbitrationTimelockChangeScheduled(uint256 newDelay, uint64 executeAfter);
    event ArbitrationTimelockChangeCancelled();
    event ProjectRegistered(
        bytes32 indexed projectId,
        address indexed payout,
        bytes32 indexed parentId,
        uint16 upstreamBps,
        uint16 minUpstreamBps,
        uint8 depth
    );
    event PayoutAddressUpdated(bytes32 indexed projectId, address indexed oldPayout, address indexed newPayout);
    event UpstreamSplitScheduled(
        bytes32 indexed childId, bytes32 indexed parentId, uint16 upstreamBps, uint64 executeAfter
    );
    event UpstreamSplitAttached(bytes32 indexed childId, bytes32 indexed parentId, uint16 upstreamBps);
    event UpstreamSplitCancelled(bytes32 indexed childId);
    event PaymentRouted(
        bytes32 indexed projectId,
        address indexed payer,
        address indexed token,
        uint256 amount,
        address curator,
        uint256 curatorAmount,
        uint256 netAmount
    );
    event Withdrawn(address indexed account, address indexed token, uint256 amount);
    event ExcessSwept(address indexed token, address indexed to, uint256 amount);

    constructor() EIP712("ForkPlayRevenueSplitDAG", "1") Ownable(msg.sender) {}

    function setRegistrar(address registrar, bool allowed) external onlyOwner {
        if (registrar == address(0)) revert ZeroAddress();
        authorizedRegistrars[registrar] = allowed;
        emit RegistrarUpdated(registrar, allowed);
    }

    function setArbitrator(address arbitrator, bool allowed) external onlyOwner {
        if (arbitrator == address(0)) revert ZeroAddress();
        authorizedArbitrators[arbitrator] = allowed;
        emit ArbitratorUpdated(arbitrator, allowed);
    }

    function setRegistrarSigner(address newSigner) external onlyOwner {
        if (newSigner == address(0)) revert ZeroAddress();
        address old = registrarSigner;
        registrarSigner = newSigner;
        emit RegistrarSignerUpdated(old, newSigner);
    }

    function setAuthorizedRouter(address router, bool allowed) external onlyOwner {
        if (router == address(0)) revert ZeroAddress();
        authorizedRouters[router] = allowed;
        emit AuthorizedRouterUpdated(router, allowed);
    }

    function setAllowedToken(address token, bool allowed) external onlyOwner {
        if (token == address(0)) revert ZeroAddress();
        allowedTokens[token] = allowed;
        emit AllowedTokenUpdated(token, allowed);
    }

    function setStakeContract(address newStakeContract) external onlyOwner {
        address old = address(stakeContract);
        stakeContract = IListingAndCurationStake(newStakeContract);
        emit StakeContractUpdated(old, newStakeContract);
    }

    function setArbitrationTimelock(uint256 delaySeconds) external onlyOwner {
        if (delaySeconds > MAX_ARBITRATION_TIMELOCK) revert InvalidTimelock(delaySeconds);
        if (delaySeconds < arbitrationTimelockSeconds) revert TimelockRequired();

        pendingArbitrationTimelock = 0;
        arbitrationTimelockChangeAt = 0;
        hasPendingArbitrationTimelock = false;

        uint256 old = arbitrationTimelockSeconds;
        arbitrationTimelockSeconds = delaySeconds;
        emit ArbitrationTimelockUpdated(old, delaySeconds);
    }

    function scheduleArbitrationTimelockReduction(uint256 newDelay) external onlyOwner {
        if (newDelay >= arbitrationTimelockSeconds || newDelay > MAX_ARBITRATION_TIMELOCK) {
            revert InvalidTimelock(newDelay);
        }
        uint64 executeAfter = uint64(block.timestamp + arbitrationTimelockSeconds);
        pendingArbitrationTimelock = newDelay;
        arbitrationTimelockChangeAt = executeAfter;
        hasPendingArbitrationTimelock = true;
        emit ArbitrationTimelockChangeScheduled(newDelay, executeAfter);
    }

    function executeArbitrationTimelockReduction() external onlyOwner {
        if (!hasPendingArbitrationTimelock) revert NoPendingTimelockChange();
        if (block.timestamp < arbitrationTimelockChangeAt) {
            revert TimelockChangeNotReady(arbitrationTimelockChangeAt);
        }
        uint256 old = arbitrationTimelockSeconds;
        uint256 next = pendingArbitrationTimelock;
        arbitrationTimelockSeconds = next;
        pendingArbitrationTimelock = 0;
        arbitrationTimelockChangeAt = 0;
        hasPendingArbitrationTimelock = false;
        emit ArbitrationTimelockUpdated(old, next);
    }

    function cancelArbitrationTimelockReduction() external onlyOwner {
        if (!hasPendingArbitrationTimelock) revert NoPendingTimelockChange();
        pendingArbitrationTimelock = 0;
        arbitrationTimelockChangeAt = 0;
        hasPendingArbitrationTimelock = false;
        emit ArbitrationTimelockChangeCancelled();
    }

    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    function registerProject(
        bytes32 projectId,
        address payout,
        bytes32 parentId,
        uint16 upstreamBps,
        uint16 minUpstreamBps
    ) external whenNotPaused {
        if (!authorizedRegistrars[msg.sender] && msg.sender != owner()) {
            revert UnauthorizedRegistrar();
        }
        _registerProject(projectId, payout, parentId, upstreamBps, minUpstreamBps);
    }

    function registerProjectWithSig(
        bytes32 projectId,
        address payout,
        bytes32 parentId,
        uint16 upstreamBps,
        uint16 minUpstreamBps,
        uint256 deadline,
        uint256 nonce,
        bytes calldata registrarSignature
    ) external whenNotPaused {
        if (block.timestamp > deadline) revert SignatureExpired();
        if (usedRegistrationNonces[nonce]) revert NonceAlreadyUsed(nonce);

        bytes32 structHash = keccak256(
            abi.encode(REGISTER_TYPEHASH, projectId, payout, parentId, upstreamBps, minUpstreamBps, deadline, nonce)
        );
        address signer = ECDSA.recover(_hashTypedDataV4(structHash), registrarSignature);
        bool validSigner = (registrarSigner != address(0) && signer == registrarSigner) || authorizedRegistrars[signer]
            || signer == owner();
        if (!validSigner) revert InvalidRegistrarSignature();

        usedRegistrationNonces[nonce] = true;
        _registerProject(projectId, payout, parentId, upstreamBps, minUpstreamBps);
    }

    function updatePayoutAddress(bytes32 projectId, address newPayout) external whenNotPaused {
        ProjectNode storage node = nodes[projectId];
        if (!node.registered) revert ProjectNotFound(projectId);
        if (newPayout == address(0)) revert ZeroAddress();
        if (msg.sender != node.payout) revert Unauthorized();

        address oldPayout = node.payout;
        node.payout = newPayout;
        emit PayoutAddressUpdated(projectId, oldPayout, newPayout);
    }

    function attachUpstreamSplit(bytes32 childId, bytes32 parentId, uint16 upstreamBps)
        external
        whenNotPaused
    {
        if (msg.sender != owner() && !authorizedArbitrators[msg.sender]) revert Unauthorized();
        if (arbitrationTimelockSeconds > 0) revert TimelockRequired();
        _executeAttach(childId, parentId, upstreamBps);
    }

    function scheduleAttachUpstreamSplit(bytes32 childId, bytes32 parentId, uint16 upstreamBps)
        external
        whenNotPaused
    {
        if (msg.sender != owner() && !authorizedArbitrators[msg.sender]) revert Unauthorized();
        _validateAttach(childId, parentId, upstreamBps);
        if (arbitrationTimelockSeconds == 0) {
            _executeAttach(childId, parentId, upstreamBps);
            return;
        }

        uint64 executeAfter = uint64(block.timestamp + arbitrationTimelockSeconds);
        pendingAttachments[childId] = PendingUpstreamAttach({
            parentId: parentId, upstreamBps: upstreamBps, executeAfter: executeAfter, pending: true
        });
        emit UpstreamSplitScheduled(childId, parentId, upstreamBps, executeAfter);
    }

    function executeAttachUpstreamSplit(bytes32 childId) external whenNotPaused {
        PendingUpstreamAttach memory att = pendingAttachments[childId];
        if (!att.pending) revert AttachmentNotPending();
        if (block.timestamp < att.executeAfter) revert TimelockNotElapsed(att.executeAfter);

        delete pendingAttachments[childId];
        _executeAttach(childId, att.parentId, att.upstreamBps);
    }

    function cancelAttachUpstreamSplit(bytes32 childId) external {
        if (msg.sender != owner() && !authorizedArbitrators[msg.sender]) revert Unauthorized();
        if (!pendingAttachments[childId].pending) revert AttachmentNotPending();
        delete pendingAttachments[childId];
        emit UpstreamSplitCancelled(childId);
    }

    function routePayment(bytes32 projectId, address token, uint256 amount, address curator, uint16 curatorBps)
        external
        nonReentrant
        whenNotPaused
    {
        if (!nodes[projectId].registered) revert ProjectNotFound(projectId);
        if (token == address(0)) revert ZeroAddress();
        if (!allowedTokens[token]) revert TokenNotAllowed(token);
        if (amount == 0) revert ZeroAmount();
        if (curatorBps > MAX_CURATOR_BPS) revert CuratorBpsTooHigh(curatorBps);

        uint256 balBefore = IERC20(token).balanceOf(address(this));
        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
        uint256 received = IERC20(token).balanceOf(address(this)) - balBefore;
        if (received != amount) revert FeeOnTransferNotSupported();

        accountedBalances[token] += amount;
        _creditAndEmit(projectId, msg.sender, token, amount, curator, curatorBps);
    }

    function creditPayment(
        bytes32 projectId,
        address payer,
        address token,
        uint256 amount,
        address curator,
        uint16 curatorBps
    ) external nonReentrant whenNotPaused {
        if (!authorizedRouters[msg.sender]) revert UnauthorizedRouter();
        if (!nodes[projectId].registered) revert ProjectNotFound(projectId);
        if (token == address(0) || payer == address(0)) revert ZeroAddress();
        if (!allowedTokens[token]) revert TokenNotAllowed(token);
        if (amount == 0) revert ZeroAmount();
        if (curatorBps > MAX_CURATOR_BPS) revert CuratorBpsTooHigh(curatorBps);

        uint256 unallocated = IERC20(token).balanceOf(address(this)) - accountedBalances[token];
        if (unallocated < amount) revert InsufficientReceivedAmount();

        accountedBalances[token] += amount;
        _creditAndEmit(projectId, payer, token, amount, curator, curatorBps);
    }

    function withdraw(address token) external nonReentrant {
        if (token == address(0)) revert ZeroAddress();
        uint256 amount = claimable[msg.sender][token];
        if (amount == 0) revert NothingToWithdraw();

        claimable[msg.sender][token] = 0;
        accountedBalances[token] -= amount;
        IERC20(token).safeTransfer(msg.sender, amount);

        emit Withdrawn(msg.sender, token, amount);
    }

    function sweepExcess(address token, address to) external onlyOwner nonReentrant {
        if (token == address(0) || to == address(0)) revert ZeroAddress();
        uint256 balance = IERC20(token).balanceOf(address(this));
        uint256 accounted = accountedBalances[token];
        uint256 excess = balance > accounted ? balance - accounted : 0;
        if (excess == 0) revert InsufficientExcess();

        IERC20(token).safeTransfer(to, excess);
        emit ExcessSwept(token, to, excess);
    }

    function previewSplit(bytes32 projectId, uint256 amount, address curator, uint16 curatorBps)
        external
        view
        returns (address[] memory recipients, uint256[] memory amounts)
    {
        return _previewSplit(projectId, amount, address(0), curator, curatorBps);
    }

    function previewSplit(bytes32 projectId, uint256 amount, address payer, address curator, uint16 curatorBps)
        external
        view
        returns (address[] memory recipients, uint256[] memory amounts)
    {
        return _previewSplit(projectId, amount, payer, curator, curatorBps);
    }

    function _previewSplit(bytes32 projectId, uint256 amount, address payer, address curator, uint16 curatorBps)
        internal
        view
        returns (address[] memory recipients, uint256[] memory amounts)
    {
        if (!nodes[projectId].registered) revert ProjectNotFound(projectId);
        if (curatorBps > MAX_CURATOR_BPS) revert CuratorBpsTooHigh(curatorBps);

        bool hasCurator = curator != address(0) && curatorBps > 0;
        if (hasCurator) {
            if (payer != address(0) && curator == payer) revert SelfReferralNotAllowed();
            if (address(stakeContract) != address(0) && !stakeContract.hasActiveCurationStake(curator, projectId)) {
                revert CuratorNotStaked();
            }
        }

        SplitEntry[] memory splits = _coalesceSplits(projectId);
        uint256 splitLen = splits.length;
        uint256 outLen = hasCurator ? splitLen + 1 : splitLen;

        recipients = new address[](outLen);
        amounts = new uint256[](outLen);

        uint256 curatorAmount = hasCurator ? (amount * curatorBps) / TOTAL_BPS : 0;
        uint256 netAmount = amount - curatorAmount;
        uint256 allocated = 0;

        for (uint256 i = 1; i < splitLen; ++i) {
            uint256 share = (netAmount * splits[i].bps) / TOTAL_BPS;
            recipients[i] = splits[i].recipient;
            amounts[i] = share;
            allocated += share;
        }

        recipients[0] = splits[0].recipient;
        amounts[0] = netAmount - allocated;

        if (hasCurator) {
            recipients[splitLen] = curator;
            amounts[splitLen] = curatorAmount;
        }
    }

    function getFlattenedSplits(bytes32 projectId) external view returns (SplitEntry[] memory) {
        if (!nodes[projectId].registered) revert ProjectNotFound(projectId);
        return _coalesceSplits(projectId);
    }

    function getInternalSplits(bytes32 projectId) external view returns (InternalSplit[] memory) {
        if (!nodes[projectId].registered) revert ProjectNotFound(projectId);
        return _computeDynamicInternalSplits(projectId);
    }

    function getPayout(bytes32 projectId) external view returns (address) {
        return nodes[projectId].payout;
    }

    function getEffectiveNode(bytes32 projectId)
        public
        view
        returns (bytes32 rootId, uint16 minUpstreamBps, uint8 depth)
    {
        if (!nodes[projectId].registered) revert ProjectNotFound(projectId);

        bytes32 curr = projectId;
        uint16 maxMin = 0;
        uint8 hops = 0;
        while (curr != bytes32(0)) {
            ProjectNode storage n = nodes[curr];
            if (n.minUpstreamBps > maxMin) {
                maxMin = n.minUpstreamBps;
            }
            rootId = curr;
            curr = n.parentId;
            if (curr != bytes32(0)) {
                ++hops;
            }
        }
        return (rootId, maxMin, hops);
    }

    function domainSeparator() external view returns (bytes32) {
        return _domainSeparatorV4();
    }

    function _requiredUpstreamBps(uint8 depth, uint16 parentEffectiveMin, uint16 rootFloor)
        internal
        pure
        returns (uint16 required)
    {
        required = parentEffectiveMin;
        if (depth >= 2 && rootFloor > 0) {
            uint256 sum = uint256(rootFloor) + uint256(MIN_DIRECT_PARENT_BPS);
            uint16 rootPlusDirect = sum > MAX_UPSTREAM_BPS ? MAX_UPSTREAM_BPS : uint16(sum);
            if (rootPlusDirect > required) {
                required = rootPlusDirect;
            }
        }
    }

    function _recomputeSubtreeDepthUpward(bytes32 startNode) internal {
        bytes32 curr = startNode;
        while (curr != bytes32(0)) {
            uint8 oldDepth = subtreeDepth[curr];
            uint8 newDepth = 0;
            for (uint8 h = MAX_DEPTH; h >= 1; --h) {
                if (_childSubtreeDepthCounts[curr][h] > 0) {
                    newDepth = h;
                    break;
                }
            }
            if (newDepth == oldDepth) {
                break;
            }
            subtreeDepth[curr] = newDepth;
            bytes32 p = nodes[curr].parentId;
            if (p != bytes32(0)) {
                _childSubtreeDepthCounts[p][oldDepth + 1] -= 1;
                _childSubtreeDepthCounts[p][newDepth + 1] += 1;
            }
            curr = p;
        }
    }

    function _registerProject(
        bytes32 projectId,
        address payout,
        bytes32 parentId,
        uint16 upstreamBps,
        uint16 minUpstreamBps
    ) internal {
        if (projectId == bytes32(0)) revert InvalidProjectId();
        if (payout == address(0)) revert ZeroAddress();
        if (nodes[projectId].registered) revert ProjectAlreadyRegistered(projectId);
        if (minUpstreamBps > MAX_UPSTREAM_BPS) revert InvalidBps(minUpstreamBps);
        if (upstreamBps > MAX_UPSTREAM_BPS) revert InvalidBps(upstreamBps);

        if (parentId == bytes32(0)) {
            if (upstreamBps != 0) revert InvalidBps(upstreamBps);

            nodes[projectId] = ProjectNode({
                payout: payout,
                parentId: bytes32(0),
                rootId: projectId,
                upstreamBps: 0,
                minUpstreamBps: minUpstreamBps,
                depth: 0,
                registered: true
            });
            subtreeDepth[projectId] = 0;

            emit ProjectRegistered(projectId, payout, bytes32(0), 0, minUpstreamBps, 0);
            return;
        }

        if (!nodes[parentId].registered) revert ParentNotFound(parentId);

        (bytes32 rootId, uint16 parentEffectiveMin, uint8 parentDepth) = getEffectiveNode(parentId);
        uint8 depth = parentDepth + 1;
        if (depth > MAX_DEPTH) revert MaxDepthExceeded(depth);
        if (minUpstreamBps < parentEffectiveMin) {
            revert InsufficientMinUpstreamBps(minUpstreamBps, parentEffectiveMin);
        }
        uint16 rootFloor = nodes[rootId].minUpstreamBps;
        uint16 requiredUpstream = _requiredUpstreamBps(depth, parentEffectiveMin, rootFloor);
        if (upstreamBps < requiredUpstream) {
            revert InsufficientUpstreamBps(upstreamBps, requiredUpstream);
        }

        nodes[projectId] = ProjectNode({
            payout: payout,
            parentId: parentId,
            rootId: rootId,
            upstreamBps: upstreamBps,
            minUpstreamBps: minUpstreamBps,
            depth: depth,
            registered: true
        });
        subtreeDepth[projectId] = 0;
        _childSubtreeDepthCounts[parentId][1] += 1;
        _recomputeSubtreeDepthUpward(parentId);

        emit ProjectRegistered(projectId, payout, parentId, upstreamBps, minUpstreamBps, depth);
    }

    function _validateAttach(bytes32 childId, bytes32 parentId, uint16 upstreamBps)
        internal
        view
        returns (bytes32 rootId, uint16 parentEffectiveMin, uint8 newDepth)
    {
        if (!nodes[childId].registered) revert ProjectNotFound(childId);
        if (!nodes[parentId].registered) revert ParentNotFound(parentId);
        if (childId == parentId) revert CycleDetected();

        bytes32 curr = parentId;
        uint8 parentDepth = 0;
        while (curr != bytes32(0)) {
            if (curr == childId) revert CycleDetected();
            ProjectNode storage anc = nodes[curr];
            if (anc.minUpstreamBps > parentEffectiveMin) {
                parentEffectiveMin = anc.minUpstreamBps;
            }
            rootId = curr;
            curr = anc.parentId;
            if (curr != bytes32(0)) {
                ++parentDepth;
            }
        }

        newDepth = parentDepth + 1;
        if (newDepth > MAX_DEPTH) revert MaxDepthExceeded(newDepth);
        uint8 maxDescDepth = newDepth + subtreeDepth[childId];
        if (maxDescDepth > MAX_DEPTH) revert MaxDepthExceeded(maxDescDepth);
        if (upstreamBps > MAX_UPSTREAM_BPS) revert InvalidBps(upstreamBps);

        uint16 rootFloor = nodes[rootId].minUpstreamBps;
        uint16 requiredUpstream = _requiredUpstreamBps(newDepth, parentEffectiveMin, rootFloor);
        if (upstreamBps < requiredUpstream) {
            revert InsufficientUpstreamBps(upstreamBps, requiredUpstream);
        }
    }

    function _executeAttach(bytes32 childId, bytes32 parentId, uint16 upstreamBps) internal {
        (bytes32 rootId, uint16 parentEffectiveMin, uint8 newDepth) = _validateAttach(childId, parentId, upstreamBps);
        delete pendingAttachments[childId];

        ProjectNode storage childNode = nodes[childId];
        bytes32 oldParentId = childNode.parentId;
        uint8 childSub = subtreeDepth[childId];

        if (oldParentId != parentId) {
            if (oldParentId != bytes32(0)) {
                _childSubtreeDepthCounts[oldParentId][childSub + 1] -= 1;
                _recomputeSubtreeDepthUpward(oldParentId);
            }
            childNode.parentId = parentId;
            _childSubtreeDepthCounts[parentId][childSub + 1] += 1;
            _recomputeSubtreeDepthUpward(parentId);
        }

        childNode.rootId = rootId;
        childNode.upstreamBps = upstreamBps;
        childNode.depth = newDepth;
        if (parentEffectiveMin > childNode.minUpstreamBps) {
            childNode.minUpstreamBps = parentEffectiveMin;
        }

        emit UpstreamSplitAttached(childId, parentId, upstreamBps);
    }

    function _computeDynamicInternalSplits(bytes32 projectId)
        internal
        view
        returns (InternalSplit[] memory currentSplits)
    {
        bytes32[9] memory revChain;
        uint256 count = 0;
        bytes32 curr = projectId;
        while (curr != bytes32(0)) {
            revChain[count] = curr;
            ++count;
            curr = nodes[curr].parentId;
        }

        bytes32 rootId = revChain[count - 1];
        uint16 rootFloor = nodes[rootId].minUpstreamBps;
        uint16 parentEffectiveMin = rootFloor;

        currentSplits = new InternalSplit[](1);
        currentSplits[0] = InternalSplit({projectId: rootId, bps: TOTAL_BPS});

        for (uint256 step = 1; step < count; ++step) {
            bytes32 childId = revChain[count - 1 - step];
            bytes32 parentId = revChain[count - step];
            ProjectNode storage childNode = nodes[childId];

            uint16 requiredUpstream = _requiredUpstreamBps(uint8(step), parentEffectiveMin, rootFloor);
            uint16 upBps = childNode.upstreamBps < requiredUpstream ? requiredUpstream : childNode.upstreamBps;
            if (upBps > MAX_UPSTREAM_BPS) {
                upBps = MAX_UPSTREAM_BPS;
            }

            currentSplits = _stepInternalSplits(currentSplits, childId, parentId, rootId, upBps, rootFloor);

            if (childNode.minUpstreamBps > parentEffectiveMin) {
                parentEffectiveMin = childNode.minUpstreamBps;
            }
        }
    }

    function _stepInternalSplits(
        InternalSplit[] memory parentSplits,
        bytes32 childId,
        bytes32 parentId,
        bytes32 rootId,
        uint16 upstreamBps,
        uint16 rootFloor
    ) internal pure returns (InternalSplit[] memory) {
        if (upstreamBps == 0) {
            InternalSplit[] memory single = new InternalSplit[](1);
            single[0] = InternalSplit({projectId: childId, bps: TOTAL_BPS});
            return single;
        }

        uint16 childBps = TOTAL_BPS - upstreamBps;
        uint256 parentLen = parentSplits.length;

        uint16 rootParentBps = 0;
        bool hasRoot = false;
        for (uint256 i = 0; i < parentLen; ++i) {
            if (parentSplits[i].projectId == rootId) {
                rootParentBps = parentSplits[i].bps;
                hasRoot = true;
                break;
            }
        }

        uint16 rawRootScaled = hasRoot ? uint16((uint256(rootParentBps) * upstreamBps) / TOTAL_BPS) : 0;
        bool pinRoot = hasRoot && rootFloor > 0 && rawRootScaled < rootFloor;

        InternalSplit[] memory temp = new InternalSplit[](parentLen + 1);
        temp[0] = InternalSplit({projectId: childId, bps: childBps});
        uint256 outCount = 1;
        uint16 allocated = childBps;

        if (pinRoot) {
            uint16 pinnedRoot = rootFloor <= upstreamBps ? rootFloor : upstreamBps;
            uint16 remainingUpstream = upstreamBps - pinnedRoot;
            uint16 directParentFloor = (parentId != rootId)
                ? (remainingUpstream < MIN_DIRECT_PARENT_BPS ? remainingUpstream : MIN_DIRECT_PARENT_BPS)
                : 0;
            uint16 distributableNonRoot = remainingUpstream - directParentFloor;
            uint256 nonRootParentSum = TOTAL_BPS - rootParentBps;

            for (uint256 i = 0; i < parentLen; ++i) {
                InternalSplit memory pEntry = parentSplits[i];
                uint16 scaled;
                if (pEntry.projectId == rootId) {
                    scaled = pinnedRoot;
                } else if (pEntry.projectId == parentId) {
                    uint16 extra = nonRootParentSum > 0
                        ? uint16((uint256(pEntry.bps) * distributableNonRoot) / nonRootParentSum)
                        : 0;
                    scaled = directParentFloor + extra;
                } else {
                    scaled = nonRootParentSum > 0
                        ? uint16((uint256(pEntry.bps) * distributableNonRoot) / nonRootParentSum)
                        : 0;
                }
                if (scaled > 0) {
                    allocated += scaled;
                    temp[outCount] = InternalSplit({projectId: pEntry.projectId, bps: scaled});
                    ++outCount;
                }
            }
        } else {
            for (uint256 i = 0; i < parentLen; ++i) {
                InternalSplit memory pEntry = parentSplits[i];
                uint16 scaled = uint16((uint256(pEntry.bps) * upstreamBps) / TOTAL_BPS);
                if (scaled > 0) {
                    allocated += scaled;
                    temp[outCount] = InternalSplit({projectId: pEntry.projectId, bps: scaled});
                    ++outCount;
                }
            }
        }

        uint16 rem = TOTAL_BPS - allocated;
        if (rem > 0) {
            temp[0].bps += rem;
        }

        if (outCount == temp.length) {
            return temp;
        }
        InternalSplit[] memory result = new InternalSplit[](outCount);
        for (uint256 i = 0; i < outCount; ++i) {
            result[i] = temp[i];
        }
        return result;
    }

    function _coalesceSplits(bytes32 projectId) internal view returns (SplitEntry[] memory) {
        InternalSplit[] memory raw = _computeDynamicInternalSplits(projectId);
        uint256 len = raw.length;
        SplitEntry[] memory temp = new SplitEntry[](len);
        uint256 uniqueCount = 1;
        temp[0] = SplitEntry({recipient: nodes[raw[0].projectId].payout, bps: raw[0].bps});

        for (uint256 i = 1; i < len; ++i) {
            address rec = nodes[raw[i].projectId].payout;
            uint16 b = raw[i].bps;
            bool found = false;
            for (uint256 j = 0; j < uniqueCount; ++j) {
                if (temp[j].recipient == rec) {
                    temp[j].bps += b;
                    found = true;
                    break;
                }
            }
            if (!found) {
                temp[uniqueCount] = SplitEntry({recipient: rec, bps: b});
                ++uniqueCount;
            }
        }

        if (uniqueCount == len) {
            return temp;
        }

        SplitEntry[] memory result = new SplitEntry[](uniqueCount);
        for (uint256 i = 0; i < uniqueCount; ++i) {
            result[i] = temp[i];
        }
        return result;
    }

    function _creditAndEmit(
        bytes32 projectId,
        address payer,
        address token,
        uint256 amount,
        address curator,
        uint16 curatorBps
    ) internal {
        uint256 curatorAmount = 0;
        if (curator != address(0) && curatorBps > 0) {
            if (curator == payer || curator == msg.sender) revert SelfReferralNotAllowed();
            if (address(stakeContract) != address(0) && !stakeContract.hasActiveCurationStake(curator, projectId)) {
                revert CuratorNotStaked();
            }
            curatorAmount = (amount * curatorBps) / TOTAL_BPS;
            claimable[curator][token] += curatorAmount;
        }

        uint256 netAmount = amount - curatorAmount;
        SplitEntry[] memory splits = _coalesceSplits(projectId);
        uint256 len = splits.length;
        uint256 allocated = 0;

        for (uint256 i = 1; i < len; ++i) {
            uint256 share = (netAmount * splits[i].bps) / TOTAL_BPS;
            claimable[splits[i].recipient][token] += share;
            allocated += share;
        }

        claimable[splits[0].recipient][token] += (netAmount - allocated);

        emit PaymentRouted(projectId, payer, token, amount, curator, curatorAmount, netAmount);
    }
}
