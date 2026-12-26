import { encodeAbiParameters, getAddress, keccak256, toBytes, type Address, type Hex } from "viem";
import {
  BYTES32_HEX_REGEX,
  ETHEREUM_ADDRESS_REGEX,
  ZERO_ADDRESS,
  ZERO_BYTES32,
  type Bytes32Hex,
} from "../schemas/forkplay-manifest.js";

/**
 * Canonical on-chain bytes32 ID for a ForkPlay project:
 * keccak256(toBytes(slug))
 */
export function computeOnChainProjectId(slug: string): Bytes32Hex {
  const trimmed = slug.trim();
  if (!trimmed) {
    throw new Error("Project slug must not be empty");
  }
  return keccak256(toBytes(trimmed)) as Bytes32Hex;
}

/**
 * Canonical on-chain bytes32 ID for a GitHub issue bounty:
 * keccak256(toBytes(`${githubIssueOwner}/${githubIssueRepo}#${githubIssueNumber}`))
 */
export function computeOnChainBountyId(
  githubIssueOwner: string,
  githubIssueRepo: string,
  githubIssueNumber: number | bigint,
): Bytes32Hex {
  const owner = githubIssueOwner.trim();
  const repo = githubIssueRepo.trim();
  const issueNum = BigInt(githubIssueNumber);
  if (!owner || !repo) {
    throw new Error("GitHub issue owner and repo must not be empty");
  }
  if (issueNum <= 0n) {
    throw new Error("GitHub issue number must be positive");
  }
  return keccak256(toBytes(`${owner}/${repo}#${issueNum.toString()}`)) as Bytes32Hex;
}

/**
 * Canonical v2 on-chain bytes32 ID for a curation stake matching ListingAndCurationStake.sol:
 * keccak256(abi.encode(curator, projectId, keccak256(toBytes(listSlug))))
 */
export function computeOnChainStakeIdV2(
  curatorWallet: string,
  projectIdBytes32: string,
  listSlug: string,
): Bytes32Hex {
  if (!ETHEREUM_ADDRESS_REGEX.test(curatorWallet)) {
    throw new Error(`Invalid curator wallet address: ${curatorWallet}`);
  }
  if (curatorWallet.toLowerCase() === ZERO_ADDRESS) {
    throw new Error("Curator wallet must not be the zero address");
  }
  const normalizedProjectId = projectIdBytes32.trim();
  if (
    !BYTES32_HEX_REGEX.test(normalizedProjectId) ||
    normalizedProjectId.toLowerCase() === ZERO_BYTES32
  ) {
    throw new Error(`Invalid projectId bytes32: ${projectIdBytes32}`);
  }
  const lSlug = listSlug.trim();
  if (!lSlug) {
    throw new Error("Curation list slug must not be empty");
  }
  const salt = keccak256(toBytes(lSlug));
  return keccak256(
    encodeAbiParameters(
      [{ type: "address" }, { type: "bytes32" }, { type: "bytes32" }],
      [getAddress(curatorWallet), normalizedProjectId as Hex, salt],
    ),
  ) as Bytes32Hex;
}

/**
 * Canonical on-chain bytes32 ID for a curation stake, accepting either a project slug
 * or an already-hashed 32-byte projectId and delegating to `computeOnChainStakeIdV2`.
 */
export function computeOnChainStakeId(
  curatorWallet: string,
  projectSlugOrId: string,
  curationListSlug: string,
): Bytes32Hex {
  const trimmedProject = projectSlugOrId.trim();
  if (!trimmedProject) {
    throw new Error("Project slug or ID must not be empty");
  }
  const projectId = BYTES32_HEX_REGEX.test(trimmedProject)
    ? (trimmedProject as Bytes32Hex)
    : computeOnChainProjectId(trimmedProject);
  return computeOnChainStakeIdV2(curatorWallet, projectId, curationListSlug);
}

/**
 * Canonical EIP-712 recipientsHash matching BountyEscrow.sol:
 * keccak256(abi.encode(recipients, bps))
 */
export function computeRecipientsHash(
  recipients: readonly string[],
  bps: readonly number[],
): Bytes32Hex {
  if (recipients.length === 0) {
    throw new Error("Recipients array must not be empty");
  }
  if (recipients.length !== bps.length) {
    throw new Error(
      `Recipients length (${recipients.length}) must match bps length (${bps.length})`,
    );
  }

  const normalizedRecipients: Address[] = recipients.map((addr) => {
    if (!ETHEREUM_ADDRESS_REGEX.test(addr) || addr.toLowerCase() === ZERO_ADDRESS) {
      throw new Error(`Invalid recipient address: ${addr}`);
    }
    return getAddress(addr);
  });

  let totalBps = 0;
  for (const value of bps) {
    if (!Number.isInteger(value) || value < 0 || value > 10_000) {
      throw new Error(`Invalid bps value: ${value}`);
    }
    totalBps += value;
  }
  if (totalBps !== 10_000) {
    throw new Error(`Recipients bps must sum to 10000, got ${totalBps}`);
  }

  return keccak256(
    encodeAbiParameters([{ type: "address[]" }, { type: "uint16[]" }], [normalizedRecipients, bps]),
  ) as Bytes32Hex;
}

// Aliases matching SPEC.md §4.2 naming
export const deriveProjectId = computeOnChainProjectId;
export const deriveBountyId = computeOnChainBountyId;
export const deriveStakeId = computeOnChainStakeId;
