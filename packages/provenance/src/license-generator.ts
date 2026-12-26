import { z } from "zod";
import { getBrandingConfig } from "@forkplay/shared";

export const COMMERCIAL_EXEMPTION_USD_PER_YEAR = 25_000;

export const OSI_STANDARD_LICENSES = [
  "MIT",
  "Apache-2.0",
  "BSD-3-Clause",
  "GPL-3.0",
  "MPL-2.0",
] as const;

const OSI_LICENSE_LOOKUP = new Map<string, string>(
  OSI_STANDARD_LICENSES.map((id) => [id.toLowerCase(), id]),
);

export const GenerateRevenueShareLicenseParamsSchema = z.object({
  title: z.string().min(1).max(160),
  slug: z
    .string()
    .regex(/^[a-z0-9-]+$/, "Slug must contain lowercase alphanumeric characters and hyphens")
    .min(2)
    .max(100),
  authorName: z.string().min(1).max(160),
  authorHandle: z.string().min(1).max(100).optional(),
  githubOwner: z.string().min(1).max(100).optional(),
  githubRepo: z.string().min(1).max(100).optional(),
  minUpstreamBps: z.number().int().min(0).max(5000),
  licenseId: z.string().min(1).max(100).default("ForkPlay-RS-1.0"),
  platformName: z.string().min(1).max(100).optional(),
  effectiveYear: z.number().int().min(2020).max(2100).optional(),
});

export type GenerateRevenueShareLicenseParams = z.input<
  typeof GenerateRevenueShareLicenseParamsSchema
>;

export type GenerateLicenseDocumentParams = GenerateRevenueShareLicenseParams;

/**
 * Formats basis points (100 bps = 1%) into a percentage string.
 */
function formatBpsPercent(bps: number): string {
  return `${(bps / 100).toFixed(2)}%`;
}

export function isOsiStandardLicense(licenseId: string): boolean {
  return OSI_LICENSE_LOOKUP.has(licenseId.trim().toLowerCase());
}

function renderOsiLicenseDocument(
  osiId: string,
  params: z.output<typeof GenerateRevenueShareLicenseParamsSchema>,
  platformName: string,
  year: number,
  authorDisplay: string,
  repoDisplay: string,
): string {
  const notices: Record<string, string> = {
    MIT: `Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, subject to the standard MIT copyright and permission notice.`,
    "Apache-2.0": `Licensed under the Apache License, Version 2.0 (the "License"); you may not use this file except in compliance with the License. You may obtain a copy of the License at https://www.apache.org/licenses/LICENSE-2.0.`,
    "BSD-3-Clause": `Redistribution and use in source and binary forms, with or without modification, are permitted provided that the standard BSD 3-Clause conditions (source notice, binary notice, and non-endorsement clause) are met.`,
    "GPL-3.0": `This program is free software: you can redistribute it and/or modify it under the terms of the GNU General Public License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later version.`,
    "MPL-2.0": `This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, you can obtain one at https://mozilla.org/MPL/2.0/.`,
  };

  const summary = notices[osiId] ?? `Distributed under the ${osiId} OSI-approved license.`;

  return `# ${params.title} — ${osiId} License Notice

## Project Metadata

- **Project Title:** ${params.title}
- **Project Slug:** \`${params.slug}\`
- **Copyright (c) ${year}:** ${authorDisplay}
- **Source Repository:** ${repoDisplay}
- **License Identifier:** \`${osiId}\` (OSI-Approved Open Source)

---

## License Grant

${summary}

> **Note:** Because **${params.title}** uses the OSI-approved **${osiId}** license, it imposes **no** ForkPlay-RS-1.0 revenue-sharing obligation. Optional upstream patronage splits configured on ${platformName} are voluntary.

---

## Warranty Disclaimer

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE, AND NONINFRINGEMENT.
`;
}

/**
 * Generates the appropriate license document for a project:
 * - For OSI-approved standard licenses (`MIT`, `Apache-2.0`, `BSD-3-Clause`, `GPL-3.0`, `MPL-2.0`),
 *   returns the standard license notice + attribution metadata without wrapping it in Revenue-Share obligations.
 * - Otherwise, renders the unified Source-Available Revenue-Share License (`ForkPlay-RS-1.0`).
 */
export function generateLicenseDocument(rawParams: GenerateLicenseDocumentParams): string {
  const params = GenerateRevenueShareLicenseParamsSchema.parse(rawParams);
  const platformName = params.platformName ?? getBrandingConfig().appName;
  const year = params.effectiveYear ?? new Date().getUTCFullYear();

  const authorDisplay = params.authorHandle
    ? `${params.authorName} (@${params.authorHandle})`
    : params.authorName;

  const repoDisplay =
    params.githubOwner && params.githubRepo
      ? `https://github.com/${params.githubOwner}/${params.githubRepo}`
      : (params.githubRepo ?? "Not specified");

  const matchedOsi = OSI_LICENSE_LOOKUP.get(params.licenseId.trim().toLowerCase());
  if (matchedOsi) {
    return renderOsiLicenseDocument(
      matchedOsi,
      params,
      platformName,
      year,
      authorDisplay,
      repoDisplay,
    );
  }

  const minPercent = formatBpsPercent(params.minUpstreamBps);

  return `# ${platformName} Source-Available Revenue-Share License (${params.licenseId})

> **Legal Disclaimer:** Template for legal review; not formal legal advice. Consult qualified IP and commercial counsel before relying on this template for commercial licensing or enforcement.

---

## 1. Project Metadata

- **Project Title:** ${params.title}
- **Project Slug:** \`${params.slug}\`
- **Upstream Author / Licensor:** ${authorDisplay}
- **Source Repository:** ${repoDisplay}
- **License Class:** Source-Available Revenue-Share (\`${params.licenseId}\`)
- **Minimum Upstream Revenue Share:** \`${params.minUpstreamBps} bps\` (${minPercent})
- **Free Commercial Threshold:** $${COMMERCIAL_EXEMPTION_USD_PER_YEAR.toLocaleString("en-US")} USD / year
- **Copyright Year:** ${year}

---

## 2. Grant of Rights & Derivative Works

Subject to strict compliance with **Sections 3 and 4**, the Licensor grants any licensee a worldwide, non-exclusive, source-available license to inspect, compile, run, modify, and create derivative works ("Forks", "Mods", "Plugins", or "Total Conversions") from the Software Code of **${params.title}** (\`${params.slug}\`), and to distribute or monetize them across any platform or distribution channel.

---

## 3. Code vs. Art, Audio & Brand Assets Separation

1. **Software Code:** Source code, game logic, shaders, and modding hooks are licensed under this Source-Available Revenue-Share License.
2. **Art, Audio & Brand Assets:** Unless explicitly designated by the Licensor in the repository, trademarks, logos, game title branding, narrative IP, and proprietary visual/audio assets remain reserved to the Licensor and may require separate asset-pack permission for standalone commercial redistribution.

---

## 4. Upstream Revenue-Sharing, Threshold & Preservation Conditions

1. **Non-Commercial & Small-Indie Threshold:**
   - Non-commercial, free-to-play, and hobbyist Forks incur **0 USDC** monetary royalty obligation.
   - Commercial Forks generating at or below **$25,000 USD / year** in cumulative gross receipts across all distribution channels are exempt from monetary revenue sharing for that calendar year, provided attribution and \`forkplay.json\` preservation are maintained.
2. **Commercial Revenue Split Across All Channels:** Above the $25,000 USD / year threshold, any monetized Fork distributed via ${platformName}, Steam, itch.io, direct sales, or any compatible patronage/payment rail MUST allocate at least **${minPercent} (\`${params.minUpstreamBps} bps\`, capped at \`5000 bps\` / 50.00%)** of net commercial proceeds (gross receipts less verifiable store/payment processing fees and taxes, or capped gross equivalent) to the upstream lineage graph rooted at \`${params.slug}\` (after optional verified curator pool allocations capped at \`200 bps\` / 2.00%).
3. **Multi-Hop Lineage & Root-Floor Propagation:** Downstream forks inherit this flattened split obligation recursively up to \`MAX_DEPTH = 8\` with monotonic root-floor preservation (\`child.minUpstreamBps >= parent.minUpstreamBps\`).
4. **\`forkplay.json\` Preservation & Anti-Concealment:** Every derivative repository or source archive MUST preserve attribution notices and a valid \`forkplay.json\` referencing \`upstream.parentSlug = "${params.slug}"\` (or the immediate parent) with \`upstream.splitBps >= ${params.minUpstreamBps}\`. Stripping or falsifying provenance metadata is a material breach.
5. **Time-Delayed Public Source Respect:** Where pre-release builds or private branches are governed by a Time-Delayed Public Source schedule, early-access patrons may not redistribute gated materials prior to their designated \`PUBLIC_FORKABLE\` unlock condition.

---

## 5. Termination & 30-Day Cure

This License terminates automatically if You monetize a Fork above the commercial threshold while failing to remit the required \`${params.minUpstreamBps} bps\` upstream share, or if You strip or falsify \`forkplay.json\` or attribution notices. For a first-time inadvertent breach, rights are reinstated if cured within **thirty (30) days** of written or on-platform dispute notice (including attaching the compliant upstream split and settling accrued arrears).

---

## 6. Warranty Disclaimer & Limitation of Liability

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE, AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES, OR OTHER LIABILITY ARISING FROM THE SOFTWARE OR ITS USE.

---

*Generated by ${platformName} Provenance Engine — Template for legal review; not formal legal advice.*
`;
}

/**
 * Backward-compatible alias for `generateLicenseDocument`.
 */
export function generateRevenueShareLicense(rawParams: GenerateRevenueShareLicenseParams): string {
  return generateLicenseDocument(rawParams);
}
