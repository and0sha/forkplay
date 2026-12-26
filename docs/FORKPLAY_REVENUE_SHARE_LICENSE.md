# ForkPlay Source-Available Revenue-Share License (`ForkPlay-RS-1.0`)

> **IMPORTANT LEGAL DISCLAIMER:**  
> **THIS DOCUMENT IS A COMMUNITY TEMPLATE FOR LEGAL REVIEW ONLY AND DOES NOT CONSTITUTE FORMAL LEGAL ADVICE.**  
> No attorney-client relationship is formed by using, copying, or distributing this template. Before adopting this license for a commercial project, game studio, or software release, consult qualified intellectual property and commercial counsel in your jurisdiction.

---

## 1. Definitions

- **"Licensor"** means the copyright holder(s) of the Original Work identified in the repository root and `forkplay.json`.
- **"Software Code"** means the source code, game logic, shaders, build scripts, documentation, and modding hooks distributed under this License.
- **"Reserved Assets"** means trademarks, logos, game title branding, narrative IP, and proprietary visual or audio assets not explicitly placed under `ForkPlay-RS-1.0` by the Licensor.
- **"Derivative Work"** means any modification, mod, plugin, total conversion, port, remix, or software fork that incorporates, adapts, or links against a substantial portion of the Software Code (as determined by copyright law or verifiable structural provenance).
- **"Manifest"** means the `forkplay.json` file located at the root of the repository specifying `slug`, `minUpstreamBps`, `upstream`, and `agentContext`.
- **"Commercial Threshold"** means **$25,000 USD / year** in cumulative gross receipts generated across all distribution channels (including ForkPlay, Steam, itch.io, direct sales, and external patronage platforms).
- **"Minimum Upstream Share (`minUpstreamBps`)"** means the non-negative basis-point percentage (`100 bps = 1%`, `5000 bps = 50%` maximum cap) declared by the Licensor in the Work's `forkplay.json` and `RevenueSplitDAG`.

---

## 2. Grant of Rights (Source-Available)

Subject to strict compliance with **Section 3 (Code vs. Assets Separation)** and **Section 4 (Conditions)**, the Licensor hereby grants You a worldwide, non-exclusive, source-available, royalty-bearing (solely above the Commercial Threshold as specified in Section 4.3) perpetual license to:

1. **Inspect, compile, and run** the Software Code locally or on private/public servers;
2. **Fork, modify, and create Derivative Works** (whether authored by humans or AI coding agents); and
3. **Distribute and monetize** the Software Code and Derivative Works across any platform or distribution channel.

_Note: Projects whose `forkplay.json` declares an OSI-approved standard license (`MIT`, `Apache-2.0`, `BSD-3-Clause`, `GPL-3.0`, `MPL-2.0`) are governed solely by that OSI license without `ForkPlay-RS-1.0` revenue-sharing obligations._

---

## 3. Code vs. Art, Audio & Brand Assets Separation

1. **Software Code:** All source code and modding interfaces are licensed under `ForkPlay-RS-1.0`.
2. **Art, Audio & Brand Assets:** Unless the Licensor explicitly includes visual, audio, or branding assets under this License, Reserved Assets remain the exclusive property of the Licensor. Commercial Total Conversions or standalone forks must supply original art/audio/branding or obtain separate written permission to redistribute Reserved Assets.

---

## 4. Conditions (Attribution, Manifest & Revenue-Share)

The rights granted in Section 2 are expressly conditioned upon ALL of the following requirements:

### 4.1 Attribution & License Preservation

You must retain all existing copyright notices, this License file, and a prominent attribution link to the Licensor's original repository and ForkPlay project slug in all source and binary distributions.

### 4.2 Preservation of `forkplay.json` & Provenance Transparency

You must preserve a valid `forkplay.json` Manifest in the root of any Derivative Work. You must **not** strip, obfuscate, or falsify commit history, copyright headers, or the `upstream` reference in `forkplay.json` to disguise a Derivative Work as an independent original work.

### 4.3 Upstream Revenue-Share Obligation & $25,000 USD/Year Threshold

1. **Non-Commercial & Hobbyist Exception:** Non-commercial, free-to-play, or unpaid hobbyist forks incur **0 USDC** monetary obligation so long as Attribution (4.1) and Manifest Preservation (4.2) are maintained.
2. **Small-Indie Commercial Exemption:** Commercial Derivative Works generating **$25,000 USD / year or less** in cumulative gross receipts across all distribution channels are exempt from monetary royalty sharing for that calendar year.
3. **Net / Capped Gross Commercial Split:** Above the $25,000 USD / year Commercial Threshold, any monetized Derivative Work distributed through ForkPlay, Steam, itch.io, direct checkout, or any external channel must route or remit **at least `minUpstreamBps`** (capped at `5000 bps` / 50%) of net commercial proceeds (gross receipts less verifiable store/payment processing fees and taxes, or a capped gross equivalent) through a compliant `RevenueSplitDAG` or auditable payout ledger to the direct parent Work and its upstream ancestors.
4. **Monotonic Root-Floor Inheritance:** Multi-hop forks inherit `child.minUpstreamBps >= parent.minUpstreamBps` recursively up to `MAX_DEPTH = 8`, preserving the root creator's minimum floor across deep fork chains.

### 4.4 Time-Delayed Public Source Respect

Where the Licensor distributes gated pre-release builds or private development branches under a Time-Delayed Public Source schedule, early-access patrons may not redistribute gated materials prior to their designated `PUBLIC_FORKABLE` unlock condition unless explicitly authorized by the Licensor.

---

## 5. Termination & 30-Day Cure

This License and the rights granted hereunder terminate automatically if You:

- Monetize a Derivative Work above the $25,000 USD / year Commercial Threshold while failing to remit the required `minUpstreamBps` upstream share; or
- Remove or falsify `forkplay.json`, attribution notices, or upstream lineage metadata to evade revenue sharing.

Upon curing the breach within **thirty (30) days** of written or on-platform dispute notice (including attaching the compliant upstream split and settling any accrued arrears), rights for a first-time inadvertent breach are reinstated.

---

## 6. Disclaimer of Warranty & Limitation of Liability

THE WORK IS PROVIDED **"AS IS"**, WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE, TITLE, AND NON-INFRINGEMENT. IN NO EVENT SHALL THE LICENSOR OR CONTRIBUTORS BE LIABLE FOR ANY CLAIM, DAMAGES, OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT, OR OTHERWISE, ARISING FROM, OUT OF, OR IN CONNECTION WITH THE WORK OR THE USE OR OTHER DEALINGS IN THE WORK.

---

## 7. Template Parameter Block (Auto-Populated per Project)

```text
Project Title:        {{PROJECT_TITLE}}
Project Slug:         {{PROJECT_SLUG}}
Licensor / Creator:   {{CREATOR_NAME}} ({{PAYOUT_ADDRESS}})
GitHub Repository:    https://github.com/{{GITHUB_OWNER}}/{{GITHUB_REPO}}
Minimum Upstream BPS: {{MIN_UPSTREAM_BPS}} bps
```
