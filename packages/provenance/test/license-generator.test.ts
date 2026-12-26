import { describe, expect, it } from "vitest";
import {
  generateLicenseDocument,
  generateRevenueShareLicense,
  isOsiStandardLicense,
  OSI_STANDARD_LICENSES,
} from "../src/license-generator.js";

describe("Source-Available Revenue-Share & OSI License Generator", () => {
  it("renders unified ForkPlay-RS-1.0 Source-Available Revenue-Share document", () => {
    const md = generateRevenueShareLicense({
      title: "Iron Hollow",
      slug: "iron-hollow",
      authorName: "Ada Lovelace",
      authorHandle: "ada",
      githubOwner: "iron-studio",
      githubRepo: "iron-hollow",
      minUpstreamBps: 1500,
      effectiveYear: 2026,
    });

    expect(md).toContain("Source-Available Revenue-Share");
    expect(md).not.toContain("Open Source");
    expect(md).toContain("Iron Hollow");
    expect(md).toContain("`iron-hollow`");
    expect(md).toContain("Ada Lovelace (@ada)");
    expect(md).toContain("https://github.com/iron-studio/iron-hollow");
    expect(md).toContain("1500 bps");
    expect(md).toContain("15.00%");
    expect(md).toContain("$25,000 USD / year");
    expect(md).toContain("Code vs. Art, Audio & Brand Assets");
    expect(md).toContain("Time-Delayed Public Source");
    expect(md).toContain("thirty (30) days");
    expect(md).toContain("forkplay.json");
    expect(md).toContain('upstream.parentSlug = "iron-hollow"');
    expect(md).toContain("Template for legal review; not formal legal advice");
  });

  it("does NOT wrap OSI-approved licenses in Revenue-Share obligations", () => {
    for (const osi of OSI_STANDARD_LICENSES) {
      expect(isOsiStandardLicense(osi)).toBe(true);
      const doc = generateLicenseDocument({
        title: "Open Engine",
        slug: "open-engine",
        authorName: "Linus",
        minUpstreamBps: 0,
        licenseId: osi,
        effectiveYear: 2026,
      });
      expect(doc).toContain(osi);
      expect(doc).toContain("OSI-Approved Open Source");
      expect(doc).not.toContain("RevenueShareObligation");
      expect(doc).not.toContain("$25,000 USD / year");
      expect(doc).not.toContain("upstream.parentSlug");

      // Backward-compatible alias also respects OSI licenses
      expect(
        generateRevenueShareLicense({
          title: "Open Engine",
          slug: "open-engine",
          authorName: "Linus",
          minUpstreamBps: 0,
          licenseId: osi,
        }),
      ).toContain("OSI-Approved Open Source");
    }
  });

  it("rejects invalid slug or out-of-range minUpstreamBps", () => {
    expect(() =>
      generateLicenseDocument({
        title: "Bad Slug",
        slug: "Invalid Slug!",
        authorName: "Dev",
        minUpstreamBps: 1000,
      }),
    ).toThrow();

    expect(() =>
      generateLicenseDocument({
        title: "Too High BPS",
        slug: "valid-slug",
        authorName: "Dev",
        minUpstreamBps: 5001,
      }),
    ).toThrow();
  });
});
