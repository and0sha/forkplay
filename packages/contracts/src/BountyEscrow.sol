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

/**
 * @title BountyEscrow
 * @notice Crowdfunded Issue-to-PR USDC escrow with EIP-712 creation auth, challenge window,
 *         claim grace period, restricted cancellation, and pull withdrawals.
 */
contract BountyEscrow is EIP712, Ownable2Step, Pausable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    bytes32 public constant CREATE_TYPEHASH =
        keccak256(
            "BountyCreationApproval(bytes32 bountyId,address creator,uint64 deadline,uint256 nonce,uint256 sigExpiry)"
        );
    bytes32 public constant CLAIM_TYPEHASH =
        keccak256(
            "ClaimApproval(bytes32 bountyId,bytes32 recipientsHash,uint256 prNumber,uint256 nonce,uint256 sigExpiry)"
        );
    uint16 public constant TOTAL_BPS = 10_000;
    uint256 public constant CLAIM_GRACE_PERIOD = 7 days;
    uint256 public constant MAX_CHALLENGE_WINDOW = 7 days;
    uint256 public constant MIN_CONTRIBUTION_USDC = 1e6;

    enum BountyStatus {
        Open,
        PendingSettlement,
        Claimed,
        Cancelled
    }

    struct Bounty {
        uint256 totalEscrowed;
        uint64 deadline;
        address creator;
        BountyStatus status;
        bool prSubmittedLock;
        uint256 contributorCount;
    }

    struct PendingClaim {
        address[] recipients;
        uint16[] bps;
        uint256 prNumber;
        uint64 executableAt;
        bool challenged;
    }

    IERC20 public immutable usdc;
    address public oracleSigner;
    uint256 public challengeWindowSeconds = 48 hours;
    uint256 public challengeBondUsdc = 10e6;
    uint256 public totalAccountedUsdc;

    mapping(address => bool) public authorizedResolvers;
    mapping(bytes32 => Bounty) public bounties;
    mapping(bytes32 => mapping(address => uint256)) public contributions;
    mapping(bytes32 => PendingClaim) private _pendingClaims;
    mapping(bytes32 => address) public claimChallenger;
    mapping(bytes32 => uint256) public claimChallengeBond;
    mapping(address => uint256) public claimable;
    mapping(uint256 => bool) public usedNonces;
    mapping(uint256 => bool) public usedCreationNonces;

    error ZeroAddress();
    error ZeroAmount();
    error ContributionBelowMinimum(uint256 amount, uint256 minimum);
    error InsufficientChallengeStake(uint256 contribution, uint256 required);
    error InvalidBountyId();
    error BountyAlreadyExists();
    error InvalidDeadline();
    error BountyNotOpen();
    error BountyExpired();
    error BountyNotRefundable();
    error NothingToRefund();
    error NothingToWithdraw();
    error Unauthorized();
    error ExternalContributorsPresent();
    error PrSubmittedLockActive();
    error EmptyEscrow();
    error SignatureExpired();
    error NonceAlreadyUsed(uint256 nonce);
    error InvalidRecipients();
    error InvalidBpsSum(uint256 sum);
    error InvalidOracleSignature();
    error InvalidChallengeWindow(uint256 windowSeconds);
    error ClaimNotPending();
    error ChallengeWindowClosed();
    error ChallengeWindowOpen();
    error AlreadyChallenged();
    error NotChallenged();
    error ClaimIsChallenged();
    error InsufficientExcess();

    event OracleSignerUpdated(address indexed oldSigner, address indexed newSigner);
    event AuthorizedResolverUpdated(address indexed resolver, bool allowed);
    event ChallengeWindowUpdated(uint256 oldWindow, uint256 newWindow);
    event ExcessSwept(address indexed token, address indexed to, uint256 amount);
    event ChallengeBondUpdated(uint256 oldBond, uint256 newBond);
    event PrSubmittedLockUpdated(bytes32 indexed bountyId, bool locked);
    event BountyCreated(
        bytes32 indexed bountyId,
        address indexed creator,
        uint64 deadline,
        uint256 initialAmount
    );
    event BountyFunded(
        bytes32 indexed bountyId,
        address indexed contributor,
        uint256 amount,
        uint256 totalEscrowed,
        uint64 deadline
    );
    event BountyCancelled(bytes32 indexed bountyId, address indexed caller);
    event BountyRefunded(bytes32 indexed bountyId, address indexed contributor, uint256 amount);
    event BountyClaimSubmitted(
        bytes32 indexed bountyId,
        uint256 indexed prNumber,
        uint64 executableAt,
        address[] recipients,
        uint16[] bps
    );
    event BountyClaimChallenged(bytes32 indexed bountyId, address indexed challenger);
    event BountyChallengeResolved(bytes32 indexed bountyId, bool claimRejected);
    event ChallengeBondRefunded(bytes32 indexed bountyId, address indexed challenger, uint256 amount);
    event ChallengeBondForfeited(
        bytes32 indexed bountyId,
        address indexed challenger,
        uint256 amount
    );
    event PendingClaimCancelled(bytes32 indexed bountyId, address indexed caller);
    event BountyClaimed(
        bytes32 indexed bountyId,
        uint256 indexed prNumber,
        uint256 totalPaid,
        address[] recipients,
        uint16[] bps
    );
    event BountyWithdrawn(address indexed recipient, uint256 amount);

    constructor(
        address usdc_,
        address oracleSigner_
    ) EIP712("ForkPlayBountyEscrow", "1") Ownable(msg.sender) {
        if (usdc_ == address(0) || oracleSigner_ == address(0)) revert ZeroAddress();
        usdc = IERC20(usdc_);
        oracleSigner = oracleSigner_;
        emit OracleSignerUpdated(address(0), oracleSigner_);
    }

    function setOracleSigner(address newSigner) external onlyOwner {
        if (newSigner == address(0)) revert ZeroAddress();
        address oldSigner = oracleSigner;
        oracleSigner = newSigner;
        emit OracleSignerUpdated(oldSigner, newSigner);
    }

    function setAuthorizedResolver(address resolver, bool allowed) external onlyOwner {
        if (resolver == address(0)) revert ZeroAddress();
        authorizedResolvers[resolver] = allowed;
        emit AuthorizedResolverUpdated(resolver, allowed);
    }

    function setChallengeWindow(uint256 windowSeconds) external onlyOwner {
        if (windowSeconds > MAX_CHALLENGE_WINDOW) revert InvalidChallengeWindow(windowSeconds);
        uint256 old = challengeWindowSeconds;
        challengeWindowSeconds = windowSeconds;
        emit ChallengeWindowUpdated(old, windowSeconds);
    }

    function setChallengeBondUsdc(uint256 newBond) external onlyOwner {
        uint256 old = challengeBondUsdc;
        challengeBondUsdc = newBond;
        emit ChallengeBondUpdated(old, newBond);
    }

    function setPrSubmittedLock(bytes32 bountyId, bool locked) external {
        if (msg.sender != oracleSigner && msg.sender != owner()) revert Unauthorized();
        Bounty storage b = bounties[bountyId];
        if (b.creator == address(0) || b.status != BountyStatus.Open) revert BountyNotOpen();
        b.prSubmittedLock = locked;
        emit PrSubmittedLockUpdated(bountyId, locked);
    }

    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    function createBountyWithSig(
        bytes32 bountyId,
        address creator,
        uint64 deadline,
        uint256 initialAmount,
        uint256 nonce,
        uint256 sigExpiry,
        bytes calldata oracleSignature
    ) external nonReentrant whenNotPaused {
        if (bountyId == bytes32(0)) revert InvalidBountyId();
        if (creator == address(0)) revert ZeroAddress();
        if (msg.sender != creator) revert Unauthorized();
        if (bounties[bountyId].creator != address(0)) revert BountyAlreadyExists();
        if (deadline <= block.timestamp) revert InvalidDeadline();
        if (block.timestamp > sigExpiry) revert SignatureExpired();
        if (usedCreationNonces[nonce]) revert NonceAlreadyUsed(nonce);

        bytes32 structHash = keccak256(
            abi.encode(CREATE_TYPEHASH, bountyId, creator, deadline, nonce, sigExpiry)
        );
        if (ECDSA.recover(_hashTypedDataV4(structHash), oracleSignature) != oracleSigner) {
            revert InvalidOracleSignature();
        }

        usedCreationNonces[nonce] = true;

        Bounty storage b = bounties[bountyId];
        b.creator = creator;
        b.deadline = deadline;
        b.status = BountyStatus.Open;

        if (initialAmount > 0) {
            if (initialAmount < MIN_CONTRIBUTION_USDC) {
                revert ContributionBelowMinimum(initialAmount, MIN_CONTRIBUTION_USDC);
            }
            b.totalEscrowed = initialAmount;
            b.contributorCount = 1;
            contributions[bountyId][msg.sender] = initialAmount;
            totalAccountedUsdc += initialAmount;
            usdc.safeTransferFrom(msg.sender, address(this), initialAmount);
            emit BountyFunded(bountyId, msg.sender, initialAmount, initialAmount, deadline);
        }

        emit BountyCreated(bountyId, creator, deadline, initialAmount);
    }

    function fundBounty(bytes32 bountyId, uint256 amount) external nonReentrant whenNotPaused {
        if (amount == 0) revert ZeroAmount();
        if (amount < MIN_CONTRIBUTION_USDC) {
            revert ContributionBelowMinimum(amount, MIN_CONTRIBUTION_USDC);
        }
        Bounty storage b = bounties[bountyId];
        if (b.creator == address(0) || b.status != BountyStatus.Open) revert BountyNotOpen();
        if (block.timestamp > b.deadline) revert BountyExpired();

        if (contributions[bountyId][msg.sender] == 0) {
            b.contributorCount += 1;
        }
        contributions[bountyId][msg.sender] += amount;
        b.totalEscrowed += amount;
        totalAccountedUsdc += amount;

        usdc.safeTransferFrom(msg.sender, address(this), amount);
        emit BountyFunded(bountyId, msg.sender, amount, b.totalEscrowed, b.deadline);
    }

    function cancelBounty(bytes32 bountyId) external {
        Bounty storage b = bounties[bountyId];
        if (b.creator == address(0) || b.status != BountyStatus.Open) revert BountyNotOpen();

        if (msg.sender != owner()) {
            if (msg.sender != b.creator) revert Unauthorized();
            if (b.prSubmittedLock) revert PrSubmittedLockActive();
            bool hasExternal = (b.contributorCount > 1) ||
                (b.contributorCount == 1 && contributions[bountyId][b.creator] == 0);
            if (hasExternal) revert ExternalContributorsPresent();
        }

        b.status = BountyStatus.Cancelled;
        emit BountyCancelled(bountyId, msg.sender);
    }

    function refund(bytes32 bountyId) external nonReentrant {
        Bounty storage b = bounties[bountyId];
        bool refundable = b.status == BountyStatus.Cancelled ||
            (b.status == BountyStatus.Open && block.timestamp > b.deadline + CLAIM_GRACE_PERIOD);
        if (!refundable) revert BountyNotRefundable();

        uint256 amount = contributions[bountyId][msg.sender];
        if (amount == 0) revert NothingToRefund();

        contributions[bountyId][msg.sender] = 0;
        b.totalEscrowed -= amount;
        totalAccountedUsdc -= amount;

        usdc.safeTransfer(msg.sender, amount);
        emit BountyRefunded(bountyId, msg.sender, amount);
    }

    function submitBountyClaimWithSig(
        bytes32 bountyId,
        address[] calldata recipients,
        uint16[] calldata bps,
        uint256 prNumber,
        uint256 nonce,
        uint256 sigExpiry,
        bytes calldata oracleSignature
    ) external nonReentrant whenNotPaused {
        Bounty storage b = bounties[bountyId];
        if (b.creator == address(0) || b.status != BountyStatus.Open) revert BountyNotOpen();
        if (b.totalEscrowed == 0) revert EmptyEscrow();
        if (block.timestamp > b.deadline + CLAIM_GRACE_PERIOD) revert BountyExpired();
        if (block.timestamp > sigExpiry) revert SignatureExpired();
        if (usedNonces[nonce]) revert NonceAlreadyUsed(nonce);

        uint256 len = recipients.length;
        if (len == 0 || len != bps.length) revert InvalidRecipients();

        uint256 sumBps = 0;
        for (uint256 i = 0; i < len; ++i) {
            if (recipients[i] == address(0)) revert ZeroAddress();
            sumBps += bps[i];
        }
        if (sumBps != TOTAL_BPS) revert InvalidBpsSum(sumBps);

        _verifyClaimSignature(bountyId, recipients, bps, prNumber, nonce, sigExpiry, oracleSignature);
        usedNonces[nonce] = true;

        if (challengeWindowSeconds == 0) {
            _creditClaim(bountyId, b, recipients, bps, prNumber);
            return;
        }

        uint64 executableAt = uint64(block.timestamp + challengeWindowSeconds);
        b.status = BountyStatus.PendingSettlement;

        PendingClaim storage pc = _pendingClaims[bountyId];
        pc.recipients = recipients;
        pc.bps = bps;
        pc.prNumber = prNumber;
        pc.executableAt = executableAt;
        pc.challenged = false;

        emit BountyClaimSubmitted(bountyId, prNumber, executableAt, recipients, bps);
    }

    function challengeBountyClaim(bytes32 bountyId) external nonReentrant {
        Bounty storage b = bounties[bountyId];
        if (b.status != BountyStatus.PendingSettlement) revert ClaimNotPending();

        PendingClaim storage pc = _pendingClaims[bountyId];
        if (block.timestamp >= pc.executableAt) revert ChallengeWindowClosed();
        if (pc.challenged) revert AlreadyChallenged();

        uint256 bond = 0;
        if (msg.sender != owner()) {
            uint256 contrib = contributions[bountyId][msg.sender];
            if (contrib == 0) revert Unauthorized();
            uint256 minRequired = (b.totalEscrowed + 99) / 100;
            if (minRequired < MIN_CONTRIBUTION_USDC) {
                minRequired = MIN_CONTRIBUTION_USDC;
            }
            if (contrib < MIN_CONTRIBUTION_USDC || contrib * 100 < b.totalEscrowed) {
                revert InsufficientChallengeStake(contrib, minRequired);
            }
            bond = challengeBondUsdc;
        }

        pc.challenged = true;
        claimChallenger[bountyId] = msg.sender;
        if (bond > 0) {
            claimChallengeBond[bountyId] = bond;
            totalAccountedUsdc += bond;
            usdc.safeTransferFrom(msg.sender, address(this), bond);
        }

        emit BountyClaimChallenged(bountyId, msg.sender);
    }

    function resolveChallenge(bytes32 bountyId, bool rejectClaim) external nonReentrant {
        if (msg.sender != owner() && !authorizedResolvers[msg.sender]) revert Unauthorized();
        Bounty storage b = bounties[bountyId];
        if (b.status != BountyStatus.PendingSettlement) revert ClaimNotPending();

        PendingClaim storage pc = _pendingClaims[bountyId];
        if (!pc.challenged) revert NotChallenged();

        address challenger = claimChallenger[bountyId];
        uint256 bond = claimChallengeBond[bountyId];
        delete claimChallenger[bountyId];
        delete claimChallengeBond[bountyId];

        if (rejectClaim) {
            delete _pendingClaims[bountyId];
            b.status = BountyStatus.Open;
            if (bond > 0 && challenger != address(0)) {
                claimable[challenger] += bond;
                emit ChallengeBondRefunded(bountyId, challenger, bond);
            }
            emit BountyChallengeResolved(bountyId, true);
            return;
        }

        if (bond > 0) {
            b.totalEscrowed += bond;
            emit ChallengeBondForfeited(bountyId, challenger, bond);
        }

        if (block.timestamp < pc.executableAt) {
            pc.challenged = false;
            emit BountyChallengeResolved(bountyId, false);
            return;
        }

        address[] memory recipients = pc.recipients;
        uint16[] memory bps = pc.bps;
        uint256 prNumber = pc.prNumber;
        delete _pendingClaims[bountyId];

        emit BountyChallengeResolved(bountyId, false);
        _creditClaimMemory(bountyId, b, recipients, bps, prNumber);
    }

    function ownerCancelPendingClaim(bytes32 bountyId) external nonReentrant {
        if (msg.sender != owner() && !authorizedResolvers[msg.sender]) revert Unauthorized();
        Bounty storage b = bounties[bountyId];
        if (b.status != BountyStatus.PendingSettlement) revert ClaimNotPending();

        address challenger = claimChallenger[bountyId];
        uint256 bond = claimChallengeBond[bountyId];
        delete _pendingClaims[bountyId];
        delete claimChallenger[bountyId];
        delete claimChallengeBond[bountyId];

        b.status = BountyStatus.Cancelled;

        if (bond > 0 && challenger != address(0)) {
            claimable[challenger] += bond;
            emit ChallengeBondRefunded(bountyId, challenger, bond);
        }

        emit PendingClaimCancelled(bountyId, msg.sender);
        emit BountyCancelled(bountyId, msg.sender);
    }

    function finalizeBountyClaim(bytes32 bountyId) external nonReentrant whenNotPaused {
        Bounty storage b = bounties[bountyId];
        if (b.status != BountyStatus.PendingSettlement) revert ClaimNotPending();

        PendingClaim storage pc = _pendingClaims[bountyId];
        if (pc.challenged) revert ClaimIsChallenged();
        if (block.timestamp < pc.executableAt) revert ChallengeWindowOpen();

        address[] memory recipients = pc.recipients;
        uint16[] memory bps = pc.bps;
        uint256 prNumber = pc.prNumber;
        delete _pendingClaims[bountyId];

        _creditClaimMemory(bountyId, b, recipients, bps, prNumber);
    }

    function withdraw() external nonReentrant {
        uint256 amount = claimable[msg.sender];
        if (amount == 0) revert NothingToWithdraw();

        claimable[msg.sender] = 0;
        totalAccountedUsdc -= amount;
        usdc.safeTransfer(msg.sender, amount);
        emit BountyWithdrawn(msg.sender, amount);
    }

    function sweepExcess(address token, address to) external onlyOwner nonReentrant {
        if (token == address(0) || to == address(0)) revert ZeroAddress();
        uint256 balance = IERC20(token).balanceOf(address(this));
        uint256 accounted = token == address(usdc) ? totalAccountedUsdc : 0;
        uint256 excess = balance > accounted ? balance - accounted : 0;
        if (excess == 0) revert InsufficientExcess();

        IERC20(token).safeTransfer(to, excess);
        emit ExcessSwept(token, to, excess);
    }

    function getPendingClaim(
        bytes32 bountyId
    )
        external
        view
        returns (
            address[] memory recipients,
            uint16[] memory bps,
            uint256 prNumber,
            uint64 executableAt,
            bool challenged
        )
    {
        PendingClaim storage pc = _pendingClaims[bountyId];
        return (pc.recipients, pc.bps, pc.prNumber, pc.executableAt, pc.challenged);
    }

    function _creditClaim(
        bytes32 bountyId,
        Bounty storage b,
        address[] calldata recipients,
        uint16[] calldata bps,
        uint256 prNumber
    ) internal {
        b.status = BountyStatus.Claimed;
        uint256 pool = b.totalEscrowed;
        b.totalEscrowed = 0;

        uint256 len = recipients.length;
        uint256 allocated = 0;
        for (uint256 i = 1; i < len; ++i) {
            uint256 share = (pool * bps[i]) / TOTAL_BPS;
            allocated += share;
            if (share > 0) {
                claimable[recipients[i]] += share;
            }
        }

        uint256 remainder = pool - allocated;
        if (remainder > 0) {
            claimable[recipients[0]] += remainder;
        }

        emit BountyClaimed(bountyId, prNumber, pool, recipients, bps);
    }

    function _creditClaimMemory(
        bytes32 bountyId,
        Bounty storage b,
        address[] memory recipients,
        uint16[] memory bps,
        uint256 prNumber
    ) internal {
        b.status = BountyStatus.Claimed;
        uint256 pool = b.totalEscrowed;
        b.totalEscrowed = 0;

        uint256 len = recipients.length;
        uint256 allocated = 0;
        for (uint256 i = 1; i < len; ++i) {
            uint256 share = (pool * bps[i]) / TOTAL_BPS;
            allocated += share;
            if (share > 0) {
                claimable[recipients[i]] += share;
            }
        }

        uint256 remainder = pool - allocated;
        if (remainder > 0) {
            claimable[recipients[0]] += remainder;
        }

        emit BountyClaimed(bountyId, prNumber, pool, recipients, bps);
    }

    function _verifyClaimSignature(
        bytes32 bountyId,
        address[] calldata recipients,
        uint16[] calldata bps,
        uint256 prNumber,
        uint256 nonce,
        uint256 sigExpiry,
        bytes calldata oracleSignature
    ) internal view {
        bytes32 recipientsHash = keccak256(abi.encode(recipients, bps));
        bytes32 structHash = keccak256(
            abi.encode(CLAIM_TYPEHASH, bountyId, recipientsHash, prNumber, nonce, sigExpiry)
        );
        bytes32 digest = _hashTypedDataV4(structHash);
        if (ECDSA.recover(digest, oracleSignature) != oracleSigner) {
            revert InvalidOracleSignature();
        }
    }

    function domainSeparator() external view returns (bytes32) {
        return _domainSeparatorV4();
    }
}
