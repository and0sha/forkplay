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
import {RevenueSplitDAG} from "./RevenueSplitDAG.sol";

/**
 * @title PatronageVault
 * @notice Handles recurring subscriptions and one-off donations in USDC, collecting optional
 *         protocol fees and crediting net amounts directly into RevenueSplitDAG under strict CEI.
 */
contract PatronageVault is EIP712, Ownable2Step, Pausable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint16 public constant TOTAL_BPS = 10_000;
    uint16 public constant MAX_PROTOCOL_FEE_BPS = 500;
    uint64 public constant MAX_DURATION_SECONDS = 3650 days;
    uint64 public constant MAX_BILLING_PERIOD = 365 days;
    uint256 public constant MIN_SUBSCRIPTION_AMOUNT = 1e6;
    bytes32 public constant TIER_QUOTE_TYPEHASH = keccak256(
        "TierQuote(bytes32 projectId,uint256 tierId,uint256 minAmount,uint64 durationSeconds,uint256 sigExpiry,uint256 nonce)"
    );

    struct TierConfig {
        uint256 minAmount;
        uint64 durationSeconds;
        bool active;
    }

    IERC20 public immutable usdc;
    RevenueSplitDAG public immutable splitDag;
    address public protocolTreasury;
    uint16 public protocolFeeBps;
    address public quoteSigner;

    mapping(bytes32 => mapping(address => uint64)) public subscriptionExpiry;
    mapping(bytes32 => mapping(address => uint256)) public subscriptionTier;
    mapping(bytes32 => mapping(address => uint256)) public subscriptionLastAmount;
    mapping(bytes32 => mapping(address => uint64)) public subscriptionLastDuration;
    mapping(bytes32 => uint256) public totalFundedUsdc;
    mapping(bytes32 => mapping(uint256 => TierConfig)) public tierConfigs;
    mapping(bytes32 => mapping(uint256 => bool)) public tierDeactivated;
    mapping(uint256 => bool) public usedQuoteNonces;

    error ZeroAddress();
    error ZeroAmount();
    error InvalidTierId();
    error InvalidDuration();
    error AmountBelowMinimum(uint256 amount, uint256 minimum);
    error TierInactive();
    error TierDurationMismatch(uint64 provided, uint64 expected);
    error Unauthorized();
    error SignatureExpired();
    error NonceAlreadyUsed(uint256 nonce);
    error InvalidQuoteSignature();
    error ProtocolFeeTooHigh(uint16 feeBps);
    error SelfReferralNotAllowed();
    error FeeOnTransferNotSupported();
    error InsufficientExcess();

    event ProtocolFeeUpdated(address indexed treasury, uint16 feeBps);
    event QuoteSignerUpdated(address indexed oldSigner, address indexed newSigner);
    event TierConfigUpdated(
        bytes32 indexed projectId, uint256 indexed tierId, uint256 minAmount, uint64 durationSeconds, bool active
    );
    event Subscribed(
        bytes32 indexed projectId,
        address indexed subscriber,
        uint256 indexed tierId,
        uint256 amount,
        uint64 newExpiry,
        address curator,
        uint16 curatorBps,
        uint256 protocolFee
    );
    event Donated(
        bytes32 indexed projectId,
        address indexed donor,
        uint256 amount,
        address curator,
        uint16 curatorBps,
        uint256 protocolFee
    );
    event ExcessSwept(address indexed token, address indexed to, uint256 amount);

    constructor(address usdc_, address splitDag_, address treasury_, uint16 feeBps_)
        EIP712("ForkPlayPatronageVault", "1")
        Ownable(msg.sender)
    {
        if (usdc_ == address(0) || splitDag_ == address(0) || treasury_ == address(0)) {
            revert ZeroAddress();
        }
        if (feeBps_ > MAX_PROTOCOL_FEE_BPS) revert ProtocolFeeTooHigh(feeBps_);

        usdc = IERC20(usdc_);
        splitDag = RevenueSplitDAG(splitDag_);
        protocolTreasury = treasury_;
        protocolFeeBps = feeBps_;
        quoteSigner = msg.sender;
        emit ProtocolFeeUpdated(treasury_, feeBps_);
        emit QuoteSignerUpdated(address(0), msg.sender);
    }

    function setProtocolFee(address treasury_, uint16 feeBps_) external onlyOwner {
        if (treasury_ == address(0)) revert ZeroAddress();
        if (feeBps_ > MAX_PROTOCOL_FEE_BPS) revert ProtocolFeeTooHigh(feeBps_);
        protocolTreasury = treasury_;
        protocolFeeBps = feeBps_;
        emit ProtocolFeeUpdated(treasury_, feeBps_);
    }

    function setQuoteSigner(address newSigner) external onlyOwner {
        if (newSigner == address(0)) revert ZeroAddress();
        address oldSigner = quoteSigner;
        quoteSigner = newSigner;
        emit QuoteSignerUpdated(oldSigner, newSigner);
    }

    function setTierConfig(bytes32 projectId, uint256 tierId, uint256 minAmount, uint64 durationSeconds, bool active)
        external
    {
        if (tierId == 0) revert InvalidTierId();
        (address payout,,,,,, bool registered) = splitDag.nodes(projectId);
        if (
            msg.sender != owner() && !splitDag.authorizedRegistrars(msg.sender) && (!registered || msg.sender != payout)
        ) {
            revert Unauthorized();
        }

        if (active) {
            if (durationSeconds == 0 || durationSeconds > MAX_BILLING_PERIOD) {
                revert InvalidDuration();
            }
            if (minAmount < MIN_SUBSCRIPTION_AMOUNT) {
                revert AmountBelowMinimum(minAmount, MIN_SUBSCRIPTION_AMOUNT);
            }
        } else if (durationSeconds > MAX_BILLING_PERIOD) {
            revert InvalidDuration();
        }

        tierDeactivated[projectId][tierId] = !active;
        tierConfigs[projectId][tierId] =
            TierConfig({minAmount: minAmount, durationSeconds: durationSeconds, active: active});
        emit TierConfigUpdated(projectId, tierId, minAmount, durationSeconds, active);
    }

    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    /// @notice Recovers ERC-20 tokens accidentally sent directly to this vault.
    /// @dev PatronageVault never retains USDC or any token balances across calls.
    function sweepExcess(address token, address to) external onlyOwner nonReentrant {
        if (token == address(0) || to == address(0)) revert ZeroAddress();
        uint256 excess = IERC20(token).balanceOf(address(this));
        if (excess == 0) revert InsufficientExcess();

        IERC20(token).safeTransfer(to, excess);
        emit ExcessSwept(token, to, excess);
    }

    function subscribe(
        bytes32 projectId,
        uint256 tierId,
        uint256 amount,
        uint64 durationSeconds,
        address curator,
        uint16 curatorBps
    ) external nonReentrant whenNotPaused {
        if (tierId == 0) revert InvalidTierId();
        if (amount == 0) revert ZeroAmount();
        if (durationSeconds == 0 || durationSeconds > MAX_BILLING_PERIOD) {
            revert InvalidDuration();
        }
        if (amount < MIN_SUBSCRIPTION_AMOUNT) {
            revert AmountBelowMinimum(amount, MIN_SUBSCRIPTION_AMOUNT);
        }

        TierConfig storage cfg = tierConfigs[projectId][tierId];
        if (!cfg.active) revert TierInactive();
        if (amount < cfg.minAmount) revert AmountBelowMinimum(amount, cfg.minAmount);
        if (durationSeconds != cfg.durationSeconds) {
            revert TierDurationMismatch(durationSeconds, cfg.durationSeconds);
        }

        if (curator == msg.sender) revert SelfReferralNotAllowed();

        _executeSubscribe(projectId, tierId, amount, cfg.minAmount, durationSeconds, curator, curatorBps);
    }

    function subscribeWithSig(
        bytes32 projectId,
        uint256 tierId,
        uint256 amount,
        uint256 minAmount,
        uint64 durationSeconds,
        address curator,
        uint16 curatorBps,
        uint256 sigExpiry,
        uint256 nonce,
        bytes calldata quoteSignature
    ) external nonReentrant whenNotPaused {
        if (tierId == 0) revert InvalidTierId();
        if (amount == 0) revert ZeroAmount();
        if (durationSeconds == 0 || durationSeconds > MAX_BILLING_PERIOD) {
            revert InvalidDuration();
        }
        if (minAmount < MIN_SUBSCRIPTION_AMOUNT) {
            revert AmountBelowMinimum(minAmount, MIN_SUBSCRIPTION_AMOUNT);
        }
        if (amount < minAmount) {
            revert AmountBelowMinimum(amount, minAmount);
        }
        if (block.timestamp > sigExpiry) revert SignatureExpired();
        if (usedQuoteNonces[nonce]) revert NonceAlreadyUsed(nonce);

        bytes32 structHash =
            keccak256(abi.encode(TIER_QUOTE_TYPEHASH, projectId, tierId, minAmount, durationSeconds, sigExpiry, nonce));
        if (ECDSA.recover(_hashTypedDataV4(structHash), quoteSignature) != quoteSigner) {
            revert InvalidQuoteSignature();
        }

        usedQuoteNonces[nonce] = true;

        TierConfig storage cfg = tierConfigs[projectId][tierId];
        if (tierDeactivated[projectId][tierId] || (cfg.minAmount > 0 && !cfg.active)) {
            revert TierInactive();
        }
        if (cfg.active) {
            if (amount < cfg.minAmount) revert AmountBelowMinimum(amount, cfg.minAmount);
            if (durationSeconds > cfg.durationSeconds) {
                revert TierDurationMismatch(durationSeconds, cfg.durationSeconds);
            }
        }

        if (curator == msg.sender) revert SelfReferralNotAllowed();

        _executeSubscribe(projectId, tierId, amount, minAmount, durationSeconds, curator, curatorBps);
    }

    function domainSeparator() external view returns (bytes32) {
        return _domainSeparatorV4();
    }

    function _executeSubscribe(
        bytes32 projectId,
        uint256 tierId,
        uint256 amount,
        uint256 unitPrice,
        uint64 durationSeconds,
        address curator,
        uint16 curatorBps
    ) internal {
        // Micro-fee truncation: fee = (amount * protocolFeeBps) / TOTAL_BPS truncates to 0
        // for dust amounts (< 40 micro-USDC at 250 bps). MIN_SUBSCRIPTION_AMOUNT (1e6)
        // ensures subscriptions remain well above the truncation threshold.
        uint256 fee = (amount * protocolFeeBps) / TOTAL_BPS;
        uint256 net = amount - fee;

        uint64 currentExpiry = subscriptionExpiry[projectId][msg.sender];
        uint256 currentTier = subscriptionTier[projectId][msg.sender];
        uint256 prevAmount = subscriptionLastAmount[projectId][msg.sender];
        uint64 prevDuration = subscriptionLastDuration[projectId][msg.sender];
        uint64 nowTs = uint64(block.timestamp);
        uint64 base;

        if (currentExpiry <= nowTs || currentTier == 0) {
            base = nowTs;
        } else if (
            currentTier == tierId
                && (
                    prevAmount == 0 || prevDuration == 0
                        || uint256(unitPrice) * uint256(prevDuration)
                            <= uint256(prevAmount) * uint256(durationSeconds)
                )
        ) {
            base = currentExpiry;
        } else {
            uint64 remaining = currentExpiry - nowTs;
            uint64 converted = 0;
            if (prevAmount > 0 && prevDuration > 0 && unitPrice > 0) {
                uint256 rawConverted = (uint256(remaining) * prevAmount * uint256(durationSeconds))
                    / (uint256(prevDuration) * unitPrice);
                if (rawConverted > uint256(remaining)) {
                    rawConverted = uint256(remaining);
                }
                converted = uint64(rawConverted);
            }
            uint64 maxCarry = MAX_DURATION_SECONDS - durationSeconds;
            if (converted > maxCarry) {
                converted = maxCarry;
            }
            base = nowTs + converted;
        }

        uint64 maxExpiry = nowTs + MAX_DURATION_SECONDS;
        uint64 newExpiry = base + durationSeconds;
        if (newExpiry > maxExpiry) {
            newExpiry = maxExpiry;
        }

        subscriptionExpiry[projectId][msg.sender] = newExpiry;
        subscriptionTier[projectId][msg.sender] = tierId;
        subscriptionLastAmount[projectId][msg.sender] = unitPrice;
        subscriptionLastDuration[projectId][msg.sender] = durationSeconds;
        totalFundedUsdc[projectId] += amount;

        if (fee > 0) {
            usdc.safeTransferFrom(msg.sender, protocolTreasury, fee);
        }

        uint256 dagBefore = usdc.balanceOf(address(splitDag));
        usdc.safeTransferFrom(msg.sender, address(splitDag), net);
        if (usdc.balanceOf(address(splitDag)) - dagBefore != net) {
            revert FeeOnTransferNotSupported();
        }

        splitDag.creditPayment(projectId, msg.sender, address(usdc), net, curator, curatorBps);

        emit Subscribed(projectId, msg.sender, tierId, amount, newExpiry, curator, curatorBps, fee);
    }

    function donate(bytes32 projectId, uint256 amount, address curator, uint16 curatorBps)
        external
        nonReentrant
        whenNotPaused
    {
        if (amount == 0) revert ZeroAmount();
        if (curator == msg.sender) revert SelfReferralNotAllowed();

        // Micro-fee truncation: fee = (amount * protocolFeeBps) / TOTAL_BPS truncates to 0
        // for dust amounts (< 40 micro-USDC at 250 bps), routing 100% as net to splitDag.
        uint256 fee = (amount * protocolFeeBps) / TOTAL_BPS;
        uint256 net = amount - fee;

        totalFundedUsdc[projectId] += amount;

        if (fee > 0) {
            usdc.safeTransferFrom(msg.sender, protocolTreasury, fee);
        }

        uint256 dagBefore = usdc.balanceOf(address(splitDag));
        usdc.safeTransferFrom(msg.sender, address(splitDag), net);
        if (usdc.balanceOf(address(splitDag)) - dagBefore != net) {
            revert FeeOnTransferNotSupported();
        }

        splitDag.creditPayment(projectId, msg.sender, address(usdc), net, curator, curatorBps);

        emit Donated(projectId, msg.sender, amount, curator, curatorBps, fee);
    }
}
