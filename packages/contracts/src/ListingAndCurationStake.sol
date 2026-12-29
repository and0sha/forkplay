// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

interface IRevenueSplitDAGMinimal {
    function getPayout(bytes32 projectId) external view returns (address);
}

/**
 * @title ListingAndCurationStake
 * @notice Manages refundable project listing bonds and skin-in-the-game curator stakes with
 *         on-chain stakeId derivation, 7-day unbonding, 30-day trustless bond release, and slashing.
 */
contract ListingAndCurationStake is Ownable2Step, Pausable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint16 public constant TOTAL_BPS = 10_000;
    uint16 public constant MAX_SLASHER_BPS = 5000;
    uint64 public constant UNBONDING_PERIOD = 7 days;
    uint64 public constant BOND_CLEAN_PERIOD = 30 days;
    uint64 public constant SLASH_LOCK_DELAY = 1 days;

    struct ListingBond {
        address depositor;
        uint256 amount;
        uint64 postedAt;
        bool active;
        bool locked;
        bool slashed;
    }

    struct CurationStake {
        address curator;
        bytes32 projectId;
        uint256 amount;
        uint64 unbondingEndsAt;
        bool active;
        bool locked;
        bool slashed;
    }

    IERC20 public immutable usdc;
    IRevenueSplitDAGMinimal public splitDag;
    uint256 public minListingBondUsdc = 10e6;
    uint256 public minCurationStakeUsdc = 5e6;
    address public protocolTreasury;
    uint256 public totalAccountedUsdc;

    mapping(address => bool) public authorizedLockers;
    mapping(address => bool) public authorizedSlashers;
    mapping(bytes32 => ListingBond) public listingBonds;
    mapping(bytes32 => uint64) public listingBondLockedAt;
    mapping(bytes32 => CurationStake) public curationStakes;
    mapping(bytes32 => uint64) public curationStakeLockedAt;
    mapping(bytes32 => mapping(address => uint256)) public activeCuratorProjectStakeCount;
    mapping(address => uint256) public withdrawableRefunds;

    error ZeroAddress();
    error InvalidProjectId();
    error ZeroAmount();
    error InsufficientListingBond(uint256 provided, uint256 required);
    error InsufficientCurationStake(uint256 provided, uint256 required);
    error BondAlreadyActive();
    error BondSlashed();
    error BondNotActive();
    error BondNotSlashed();
    error BondLocked();
    error BondNotLocked();
    error BondCleanPeriodActive();
    error StakeAlreadyActive();
    error StakeSlashed();
    error StakeNotActive();
    error StakeLocked();
    error StakeNotLocked();
    error SlashDelayActive();
    error UnstakeAlreadyRequested();
    error UnstakeNotRequested();
    error UnbondingPeriodActive();
    error Unauthorized();
    error InvalidSlashBps(uint16 slashBps);
    error NothingToWithdraw();
    error InsufficientExcess();

    event MinListingBondUpdated(uint256 oldMinBond, uint256 newMinBond);
    event MinCurationStakeUpdated(uint256 oldMinStake, uint256 newMinStake);
    event ProtocolTreasuryUpdated(address indexed oldTreasury, address indexed newTreasury);
    event AuthorizedLockerUpdated(address indexed locker, bool allowed);
    event AuthorizedSlasherUpdated(address indexed slasher, bool allowed);
    event SplitDagUpdated(address indexed oldDag, address indexed newDag);
    event RefundWithdrawn(address indexed curator, uint256 amount);
    event ExcessSwept(address indexed token, address indexed to, uint256 amount);

    event ListingBondPosted(bytes32 indexed projectId, address indexed depositor, uint256 amount);
    event ListingBondLockUpdated(bytes32 indexed projectId, bool locked);
    event ListingBondReleased(bytes32 indexed projectId, address indexed depositor, uint256 amount);
    event ListingBondSlashed(
        bytes32 indexed projectId,
        address indexed depositor,
        address indexed recipient,
        uint256 amount
    );
    event SlashedBondCleared(bytes32 indexed projectId);

    event CurationStaked(
        bytes32 indexed stakeId,
        bytes32 indexed projectId,
        address indexed curator,
        uint256 amount
    );
    event CurationLockUpdated(bytes32 indexed stakeId, bool locked);
    event CurationUnstakeRequested(bytes32 indexed stakeId, uint64 unbondingEndsAt);
    event CurationUnstaked(
        bytes32 indexed stakeId,
        bytes32 indexed projectId,
        address indexed curator,
        uint256 amount
    );
    event CurationSlashed(
        bytes32 indexed stakeId,
        bytes32 indexed projectId,
        address indexed curator,
        uint256 slashAmount,
        uint256 refundAmount,
        address recipient
    );

    constructor(address usdc_) Ownable(msg.sender) {
        if (usdc_ == address(0)) revert ZeroAddress();
        usdc = IERC20(usdc_);
        protocolTreasury = msg.sender;
        emit ProtocolTreasuryUpdated(address(0), msg.sender);
    }

    function setMinListingBondUsdc(uint256 newMinBond) external onlyOwner {
        uint256 old = minListingBondUsdc;
        minListingBondUsdc = newMinBond;
        emit MinListingBondUpdated(old, newMinBond);
    }

    function setMinCurationStakeUsdc(uint256 newMinStake) external onlyOwner {
        uint256 old = minCurationStakeUsdc;
        minCurationStakeUsdc = newMinStake;
        emit MinCurationStakeUpdated(old, newMinStake);
    }

    function setProtocolTreasury(address newTreasury) external onlyOwner {
        if (newTreasury == address(0)) revert ZeroAddress();
        address old = protocolTreasury;
        protocolTreasury = newTreasury;
        emit ProtocolTreasuryUpdated(old, newTreasury);
    }

    function setAuthorizedLocker(address locker, bool allowed) external onlyOwner {
        if (locker == address(0)) revert ZeroAddress();
        authorizedLockers[locker] = allowed;
        emit AuthorizedLockerUpdated(locker, allowed);
    }

    function setAuthorizedSlasher(address slasher, bool allowed) external onlyOwner {
        if (slasher == address(0)) revert ZeroAddress();
        authorizedSlashers[slasher] = allowed;
        emit AuthorizedSlasherUpdated(slasher, allowed);
    }

    function setSplitDag(address newSplitDag) external onlyOwner {
        address old = address(splitDag);
        splitDag = IRevenueSplitDAGMinimal(newSplitDag);
        emit SplitDagUpdated(old, newSplitDag);
    }

    function pause() external onlyOwner {
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    function postListingBond(bytes32 projectId, uint256 amount) external nonReentrant whenNotPaused {
        _postListingBond(projectId, amount, msg.sender);
    }

    function postListingBondFor(bytes32 projectId, uint256 amount, address depositor)
        external
        nonReentrant
        whenNotPaused
    {
        if (depositor == address(0)) revert ZeroAddress();
        _postListingBond(projectId, amount, depositor);
    }

    function _postListingBond(bytes32 projectId, uint256 amount, address depositor) internal {
        if (projectId == bytes32(0)) revert InvalidProjectId();
        if (amount == 0) revert ZeroAmount();
        if (amount < minListingBondUsdc) revert InsufficientListingBond(amount, minListingBondUsdc);
        if (address(splitDag) != address(0)) {
            address registeredPayout = splitDag.getPayout(projectId);
            bool isPrivileged = msg.sender == owner() || authorizedLockers[msg.sender];
            if (
                !isPrivileged &&
                (registeredPayout == address(0) ||
                    (registeredPayout != msg.sender && depositor != registeredPayout))
            ) {
                revert Unauthorized();
            }
        }

        ListingBond storage bond = listingBonds[projectId];
        if (bond.active) revert BondAlreadyActive();
        if (bond.slashed) revert BondSlashed();

        bond.depositor = depositor;
        bond.amount = amount;
        bond.postedAt = uint64(block.timestamp);
        bond.active = true;
        bond.locked = false;

        totalAccountedUsdc += amount;
        usdc.safeTransferFrom(msg.sender, address(this), amount);
        emit ListingBondPosted(projectId, depositor, amount);
    }

    function setListingBondLock(bytes32 projectId, bool locked) external {
        if (msg.sender != owner() && !authorizedLockers[msg.sender]) revert Unauthorized();
        ListingBond storage bond = listingBonds[projectId];
        if (!bond.active) revert BondNotActive();
        if (locked && !bond.locked) {
            listingBondLockedAt[projectId] = uint64(block.timestamp);
        } else if (!locked) {
            listingBondLockedAt[projectId] = 0;
        }
        bond.locked = locked;
        emit ListingBondLockUpdated(projectId, locked);
    }

    function clearSlashedBond(bytes32 projectId) external onlyOwner {
        ListingBond storage bond = listingBonds[projectId];
        if (!bond.slashed) revert BondNotSlashed();
        bond.slashed = false;
        emit SlashedBondCleared(projectId);
    }

    function releaseListingBond(bytes32 projectId) external nonReentrant {
        ListingBond storage bond = listingBonds[projectId];
        if (!bond.active) revert BondNotActive();
        if (bond.locked) revert BondLocked();

        if (msg.sender != owner()) {
            if (msg.sender != bond.depositor) revert Unauthorized();
            if (block.timestamp < bond.postedAt + BOND_CLEAN_PERIOD) revert BondCleanPeriodActive();
        }

        address depositor = bond.depositor;
        uint256 amount = bond.amount;
        bond.active = false;
        bond.amount = 0;
        bond.postedAt = 0;
        listingBondLockedAt[projectId] = 0;
        totalAccountedUsdc -= amount;

        usdc.safeTransfer(depositor, amount);
        emit ListingBondReleased(projectId, depositor, amount);
    }

    function slashListingBond(
        bytes32 projectId,
        address recipient
    ) external nonReentrant {
        if (msg.sender != owner() && !authorizedSlashers[msg.sender]) revert Unauthorized();
        address target = recipient == address(0) ? protocolTreasury : recipient;
        if (target == address(0)) revert ZeroAddress();

        ListingBond storage bond = listingBonds[projectId];
        if (!bond.active) revert BondNotActive();

        if (msg.sender != owner()) {
            if (!bond.locked) revert BondNotLocked();
            uint64 lockedAt = listingBondLockedAt[projectId];
            if (lockedAt == 0 || block.timestamp < lockedAt + SLASH_LOCK_DELAY) {
                revert SlashDelayActive();
            }
            address projectPayout =
                address(splitDag) != address(0) ? splitDag.getPayout(projectId) : address(0);
            if (
                target != protocolTreasury &&
                (projectPayout == address(0) || target != projectPayout)
            ) {
                revert Unauthorized();
            }
        }

        address depositor = bond.depositor;
        uint256 amount = bond.amount;
        bond.active = false;
        bond.locked = false;
        bond.slashed = true;
        bond.amount = 0;
        bond.postedAt = 0;
        listingBondLockedAt[projectId] = 0;
        totalAccountedUsdc -= amount;

        usdc.safeTransfer(target, amount);
        emit ListingBondSlashed(projectId, depositor, target, amount);
    }

    function computeStakeId(
        address curator,
        bytes32 projectId,
        bytes32 salt
    ) public pure returns (bytes32) {
        return keccak256(abi.encode(curator, projectId, salt));
    }

    function stakeCuration(
        bytes32 projectId,
        bytes32 salt,
        uint256 amount
    ) external nonReentrant whenNotPaused returns (bytes32 stakeId) {
        if (projectId == bytes32(0)) revert InvalidProjectId();
        if (amount == 0) revert ZeroAmount();
        if (amount < minCurationStakeUsdc) {
            revert InsufficientCurationStake(amount, minCurationStakeUsdc);
        }

        stakeId = keccak256(abi.encode(msg.sender, projectId, salt));
        CurationStake storage stake = curationStakes[stakeId];
        if (stake.active) revert StakeAlreadyActive();
        if (stake.slashed) revert StakeSlashed();

        stake.curator = msg.sender;
        stake.projectId = projectId;
        stake.amount = amount;
        stake.unbondingEndsAt = 0;
        stake.active = true;
        stake.locked = false;

        activeCuratorProjectStakeCount[projectId][msg.sender] += 1;
        totalAccountedUsdc += amount;

        usdc.safeTransferFrom(msg.sender, address(this), amount);
        emit CurationStaked(stakeId, projectId, msg.sender, amount);
    }

    function hasActiveCurationStake(
        address curator,
        bytes32 projectId
    ) external view returns (bool) {
        return activeCuratorProjectStakeCount[projectId][curator] > 0;
    }

    function setCurationLock(bytes32 stakeId, bool locked) external {
        if (msg.sender != owner() && !authorizedLockers[msg.sender]) revert Unauthorized();
        CurationStake storage stake = curationStakes[stakeId];
        if (!stake.active) revert StakeNotActive();
        if (locked && !stake.locked) {
            curationStakeLockedAt[stakeId] = uint64(block.timestamp);
        } else if (!locked) {
            curationStakeLockedAt[stakeId] = 0;
        }
        stake.locked = locked;
        emit CurationLockUpdated(stakeId, locked);
    }

    function requestUnstakeCuration(bytes32 stakeId) external whenNotPaused {
        CurationStake storage stake = curationStakes[stakeId];
        if (!stake.active) revert StakeNotActive();
        if (msg.sender != stake.curator) revert Unauthorized();
        if (stake.locked) revert StakeLocked();
        if (stake.unbondingEndsAt != 0) revert UnstakeAlreadyRequested();

        uint64 endsAt = uint64(block.timestamp + UNBONDING_PERIOD);
        stake.unbondingEndsAt = endsAt;
        activeCuratorProjectStakeCount[stake.projectId][msg.sender] -= 1;
        emit CurationUnstakeRequested(stakeId, endsAt);
    }

    function completeUnstakeCuration(bytes32 stakeId) external nonReentrant {
        CurationStake storage stake = curationStakes[stakeId];
        if (!stake.active) revert StakeNotActive();
        if (msg.sender != stake.curator) revert Unauthorized();
        if (stake.locked) revert StakeLocked();
        if (stake.unbondingEndsAt == 0) revert UnstakeNotRequested();
        if (block.timestamp < stake.unbondingEndsAt) revert UnbondingPeriodActive();

        bytes32 projectId = stake.projectId;
        uint256 amount = stake.amount;
        stake.active = false;
        stake.amount = 0;
        stake.unbondingEndsAt = 0;
        totalAccountedUsdc -= amount;

        usdc.safeTransfer(msg.sender, amount);
        emit CurationUnstaked(stakeId, projectId, msg.sender, amount);
    }

    function slashCuration(
        bytes32 stakeId,
        uint16 slashBps,
        address recipient
    ) external nonReentrant {
        if (msg.sender != owner() && !authorizedSlashers[msg.sender]) revert Unauthorized();
        address target = recipient == address(0) ? protocolTreasury : recipient;
        if (target == address(0)) revert ZeroAddress();
        if (slashBps > TOTAL_BPS) revert InvalidSlashBps(slashBps);

        CurationStake storage stake = curationStakes[stakeId];
        if (!stake.active) revert StakeNotActive();

        bytes32 projectId = stake.projectId;
        if (msg.sender != owner()) {
            if (slashBps > MAX_SLASHER_BPS) revert InvalidSlashBps(slashBps);
            if (!stake.locked) revert StakeNotLocked();
            uint64 lockedAt = curationStakeLockedAt[stakeId];
            if (lockedAt == 0 || block.timestamp < lockedAt + SLASH_LOCK_DELAY) {
                revert SlashDelayActive();
            }
            address projectPayout =
                address(splitDag) != address(0) ? splitDag.getPayout(projectId) : address(0);
            if (
                target != protocolTreasury &&
                (projectPayout == address(0) || target != projectPayout)
            ) {
                revert Unauthorized();
            }
        }

        address curator = stake.curator;
        uint256 totalAmount = stake.amount;
        bool wasUnbonding = stake.unbondingEndsAt != 0;

        stake.active = false;
        stake.locked = false;
        stake.slashed = true;
        stake.amount = 0;
        stake.unbondingEndsAt = 0;
        curationStakeLockedAt[stakeId] = 0;
        if (!wasUnbonding) {
            activeCuratorProjectStakeCount[projectId][curator] -= 1;
        }

        uint256 slashAmount = (totalAmount * slashBps) / TOTAL_BPS;
        uint256 refundAmount = totalAmount - slashAmount;

        if (slashAmount > 0) {
            totalAccountedUsdc -= slashAmount;
            usdc.safeTransfer(target, slashAmount);
        }
        if (refundAmount > 0) {
            withdrawableRefunds[curator] += refundAmount;
        }

        emit CurationSlashed(stakeId, projectId, curator, slashAmount, refundAmount, target);
    }

    function withdrawRefund() external nonReentrant {
        uint256 amount = withdrawableRefunds[msg.sender];
        if (amount == 0) revert NothingToWithdraw();
        withdrawableRefunds[msg.sender] = 0;
        totalAccountedUsdc -= amount;
        usdc.safeTransfer(msg.sender, amount);
        emit RefundWithdrawn(msg.sender, amount);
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
}
