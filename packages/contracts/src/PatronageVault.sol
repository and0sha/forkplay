// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {RevenueSplitDAG} from "./RevenueSplitDAG.sol";

/**
 * @title PatronageVault
 * @notice Handles recurring subscriptions and one-off donations in USDC, collecting optional
 *         protocol fees and crediting net amounts directly into RevenueSplitDAG under strict CEI.
 */
contract PatronageVault is Ownable2Step, Pausable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint16 public constant TOTAL_BPS = 10_000;
    uint16 public constant MAX_PROTOCOL_FEE_BPS = 500;
    uint64 public constant MAX_DURATION_SECONDS = 3650 days;

    IERC20 public immutable usdc;
    RevenueSplitDAG public immutable splitDag;
    address public protocolTreasury;
    uint16 public protocolFeeBps;

    mapping(bytes32 => mapping(address => uint64)) public subscriptionExpiry;
    mapping(bytes32 => mapping(address => uint256)) public subscriptionTier;
    mapping(bytes32 => uint256) public totalFundedUsdc;

    error ZeroAddress();
    error ZeroAmount();
    error InvalidDuration();
    error ProtocolFeeTooHigh(uint16 feeBps);
    error SelfReferralNotAllowed();
    error FeeOnTransferNotSupported();

    event ProtocolFeeUpdated(address indexed treasury, uint16 feeBps);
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

    constructor(
        address usdc_,
        address splitDag_,
        address treasury_,
        uint16 feeBps_
    ) Ownable(msg.sender) {
        if (usdc_ == address(0) || splitDag_ == address(0) || treasury_ == address(0)) {
            revert ZeroAddress();
        }
        if (feeBps_ > MAX_PROTOCOL_FEE_BPS) revert ProtocolFeeTooHigh(feeBps_);

        usdc = IERC20(usdc_);
        splitDag = RevenueSplitDAG(splitDag_);
        protocolTreasury = treasury_;
        protocolFeeBps = feeBps_;
        emit ProtocolFeeUpdated(treasury_, feeBps_);
    }

    function setProtocolFee(address treasury_, uint16 feeBps_) external onlyOwner {
        if (treasury_ == address(0)) revert ZeroAddress();
        if (feeBps_ > MAX_PROTOCOL_FEE_BPS) revert ProtocolFeeTooHigh(feeBps_);
        protocolTreasury = treasury_;
        protocolFeeBps = feeBps_;
        emit ProtocolFeeUpdated(treasury_, feeBps_);
    }

    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    function subscribe(
        bytes32 projectId,
        uint256 tierId,
        uint256 amount,
        uint64 durationSeconds,
        address curator,
        uint16 curatorBps
    ) external nonReentrant whenNotPaused {
        if (amount == 0) revert ZeroAmount();
        if (durationSeconds == 0 || durationSeconds > MAX_DURATION_SECONDS) {
            revert InvalidDuration();
        }
        if (curator == msg.sender) revert SelfReferralNotAllowed();

        uint256 fee = (amount * protocolFeeBps) / TOTAL_BPS;
        uint256 net = amount - fee;

        uint64 currentExpiry = subscriptionExpiry[projectId][msg.sender];
        uint64 base = currentExpiry > block.timestamp ? currentExpiry : uint64(block.timestamp);
        uint64 newExpiry = base + durationSeconds;

        subscriptionExpiry[projectId][msg.sender] = newExpiry;
        subscriptionTier[projectId][msg.sender] = tierId;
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

        emit Subscribed(
            projectId,
            msg.sender,
            tierId,
            amount,
            newExpiry,
            curator,
            curatorBps,
            fee
        );
    }

    function donate(
        bytes32 projectId,
        uint256 amount,
        address curator,
        uint16 curatorBps
    ) external nonReentrant whenNotPaused {
        if (amount == 0) revert ZeroAmount();
        if (curator == msg.sender) revert SelfReferralNotAllowed();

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
