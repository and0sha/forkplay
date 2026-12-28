import { describe, expect, it } from "vitest";
import {
  compareCodebases,
  compareFingerprints,
  computeFileWinnowingHashes,
  computeSimHash64,
  extractSimHashBuckets,
  fingerprintCodebase,
  MAX_TOKENS_PER_FILE,
  simhashHammingDistance,
  stripComments,
  type SourceFileInput,
} from "../src/detector.js";

const GAME_A_FILES: SourceFileInput[] = [
  {
    path: "src/engine/physics.cpp",
    content: `
      #include <cmath>
      #include "physics.hpp"

      // Integrate rigid body velocity and resolve tilemap collisions
      void integratePlayerBody(RigidBody& body, const TileMap& map, float dt) {
        const float gravity = 980.0f;
        body.velocityY += gravity * dt;
        body.posX += body.velocityX * dt;
        if (map.collidesAABB(body.posX, body.posY, body.width, body.height)) {
          body.posX -= body.velocityX * dt;
          body.velocityX = 0.0f;
        }
        body.posY += body.velocityY * dt;
        if (map.collidesAABB(body.posX, body.posY, body.width, body.height)) {
          body.posY -= body.velocityY * dt;
          body.velocityY = 0.0f;
          body.grounded = true;
        } else {
          body.grounded = false;
        }
      }
    `,
  },
  {
    path: "src/engine/combat.cpp",
    content: `
      #include "combat.hpp"

      /* Apply directional knockback and invulnerability frames */
      int applyMeleeStrike(Actor& attacker, Actor& defender, int baseDamage) {
        if (defender.invulnTimer > 0.0f) {
          return 0;
        }
        int finalDamage = baseDamage + attacker.strengthBonus - defender.armorClass;
        if (finalDamage < 1) {
          finalDamage = 1;
        }
        defender.health -= finalDamage;
        defender.invulnTimer = 0.65f;
        defender.velocityX = (defender.posX >= attacker.posX ? 1.0f : -1.0f) * 240.0f;
        defender.velocityY = -180.0f;
        return finalDamage;
      }
    `,
  },
];

const GAME_A_STRIPPED_AND_REFORMATTED: SourceFileInput[] = [
  {
    path: "core/movement.cpp",
    content: `
#include <cmath>
#include "physics.hpp"
void integratePlayerBody(RigidBody& body,const TileMap& map,float dt){
const float gravity=980.0f;body.velocityY+=gravity*dt;body.posX+=body.velocityX*dt;
if(map.collidesAABB(body.posX,body.posY,body.width,body.height)){body.posX-=body.velocityX*dt;body.velocityX=0.0f;}
body.posY+=body.velocityY*dt;
if(map.collidesAABB(body.posX,body.posY,body.width,body.height)){body.posY-=body.velocityY*dt;body.velocityY=0.0f;body.grounded=true;}
else{body.grounded=false;}}
    `,
  },
  {
    path: "core/hit_detection.cpp",
    content: `
#include "combat.hpp"
int applyMeleeStrike(Actor& attacker,Actor& defender,int baseDamage){
if(defender.invulnTimer>0.0f){return 0;}
int finalDamage=baseDamage+attacker.strengthBonus-defender.armorClass;
if(finalDamage<1){finalDamage=1;}
defender.health-=finalDamage;defender.invulnTimer=0.65f;
defender.velocityX=(defender.posX>=attacker.posX?1.0f:-1.0f)*240.0f;
defender.velocityY=-180.0f;return finalDamage;}
    `,
  },
];

const GAME_A_RENAMED_CLONE: SourceFileInput[] = [
  {
    path: "src/physics_copy.cpp",
    content: `
      #include <cmath>
      #include "physics.hpp"
      // Completely original engine!
      void stepCharacterBody(RigidBody& hero, const TileMap& world, float dt) {
        const float gravity = 980.0f;
        hero.velocityY += gravity * dt;
        hero.posX += hero.velocityX * dt;
        if (world.collidesAABB(hero.posX, hero.posY, hero.width, hero.height)) {
          hero.posX -= hero.velocityX * dt;
          hero.velocityX = 0.0f;
        }
        hero.posY += hero.velocityY * dt;
        if (world.collidesAABB(hero.posX, hero.posY, hero.width, hero.height)) {
          hero.posY -= hero.velocityY * dt;
          hero.velocityY = 0.0f;
          hero.grounded = true;
        } else {
          hero.grounded = false;
        }
      }
    `,
  },
  {
    path: "src/combat_copy.cpp",
    content: `
      #include "combat.hpp"
      int applyMeleeStrike(Actor& attacker, Actor& defender, int baseDamage) {
        if (defender.invulnTimer > 0.0f) {
          return 0;
        }
        int finalDamage = baseDamage + attacker.strengthBonus - defender.armorClass;
        if (finalDamage < 1) {
          finalDamage = 1;
        }
        defender.health -= finalDamage;
        defender.invulnTimer = 0.65f;
        defender.velocityX = (defender.posX >= attacker.posX ? 1.0f : -1.0f) * 240.0f;
        defender.velocityY = -180.0f;
        return finalDamage;
      }
    `,
  },
];

const DISTINCT_GAME_B: SourceFileInput[] = [
  {
    path: "src/puzzle/board.ts",
    content: `
      export type GemColor = "ruby" | "sapphire" | "emerald" | "amber";

      export interface BoardCell {
        row: number;
        col: number;
        gem: GemColor | null;
      }

      export function findMatchThreeRuns(grid: GemColor[][]): Array<[number, number]> {
        const matched = new Set<string>();
        const rows = grid.length;
        const cols = grid[0]?.length ?? 0;

        for (let r = 0; r < rows; r += 1) {
          for (let c = 0; c <= cols - 3; c += 1) {
            const g = grid[r]?.[c];
            if (g && g === grid[r]?.[c + 1] && g === grid[r]?.[c + 2]) {
              matched.add(r + ":" + c);
              matched.add(r + ":" + (c + 1));
              matched.add(r + ":" + (c + 2));
            }
          }
        }
        return Array.from(matched).map((key) => {
          const [r, c] = key.split(":").map(Number);
          return [r ?? 0, c ?? 0];
        });
      }
    `,
  },
  {
    path: "src/audio/synth.ts",
    content: `
      export function renderSquareWaveNote(
        frequencyHz: number,
        sampleRate: number,
        durationSeconds: number,
      ): Float32Array {
        const totalSamples = Math.floor(sampleRate * durationSeconds);
        const buffer = new Float32Array(totalSamples);
        const period = sampleRate / frequencyHz;
        for (let i = 0; i < totalSamples; i += 1) {
          const phase = (i % period) / period;
          buffer[i] = phase < 0.5 ? 0.25 : -0.25;
        }
        return buffer;
      }
    `,
  },
];

describe("Winnowing + SimHash + Jaccard Provenance Detector", () => {
  it("flags an identical codebase without upstream as suspected parasite", () => {
    const result = compareCodebases(GAME_A_FILES, GAME_A_FILES);

    expect(result.jaccardScore).toBe(1);
    expect(result.simhashDistance).toBe(0);
    expect(result.matchedFileCount).toBe(2);
    expect(result.sampleMatchedHashes.length).toBeGreaterThan(0);
    expect(result.isSuspectedParasite).toBe(true);
  });

  it("does not flag a legitimate fork that declares upstream lineage", () => {
    const result = compareCodebases(GAME_A_FILES, GAME_A_FILES, {
      hasUpstream: true,
    });

    expect(result.jaccardScore).toBe(1);
    expect(result.isSuspectedParasite).toBe(false);
  });

  it("catches comment-stripped and whitespace-reformatted clones", () => {
    const result = compareCodebases(GAME_A_STRIPPED_AND_REFORMATTED, GAME_A_FILES);

    expect(result.jaccardScore).toBe(1);
    expect(result.simhashDistance).toBe(0);
    expect(result.matchedFileCount).toBe(2);
    expect(result.isSuspectedParasite).toBe(true);
  });

  it("catches clones with renamed identifiers via Winnowing + SimHash combo rule", () => {
    const result = compareCodebases(GAME_A_RENAMED_CLONE, GAME_A_FILES);

    expect(result.jaccardScore).toBeGreaterThanOrEqual(0.25);
    expect(result.simhashDistance).toBeLessThanOrEqual(12);
    expect(result.matchedFileCount).toBe(2);
    expect(result.isSuspectedParasite).toBe(true);
  });

  it("keeps distinct games clean with low similarity (even in the same language)", () => {
    const resultTs = compareCodebases(DISTINCT_GAME_B, GAME_A_FILES);
    expect(resultTs.jaccardScore).toBeLessThan(0.1);
    expect(resultTs.matchedFileCount).toBe(0);
    expect(resultTs.isSuspectedParasite).toBe(false);

    const distinctCpp: SourceFileInput[] = [
      {
        path: "src/audio/mixer.cpp",
        content: `
          #include <vector>
          #include <algorithm>
          void mixAudioChannels(std::vector<float>& output, const std::vector<float>& track, float gain) {
            const size_t n = std::min(output.size(), track.size());
            for (size_t i = 0; i < n; ++i) {
              output[i] = std::clamp(output[i] + track[i] * gain, -1.0f, 1.0f);
            }
          }
        `,
      },
    ];
    const resultCpp = compareCodebases(distinctCpp, GAME_A_FILES);
    expect(resultCpp.jaccardScore).toBeLessThan(0.1);
    expect(resultCpp.isSuspectedParasite).toBe(false);
  });

  it("supports fingerprint persistence and comparison", () => {
    const fpA = fingerprintCodebase(GAME_A_FILES);
    const fpStripped = fingerprintCodebase(GAME_A_STRIPPED_AND_REFORMATTED);
    const fpB = fingerprintCodebase(DISTINCT_GAME_B);

    expect(fpA.simhash64).toMatch(/^[0-9a-f]{16}$/);
    expect(fpA.winnowingHashes.length).toBeGreaterThan(10);
    expect(fpA.fileCount).toBe(2);

    const match = compareFingerprints(fpStripped, fpA);
    expect(match.isSuspectedParasite).toBe(true);
    expect(match.jaccardScore).toBe(1);
    expect(match.matchedFileCount).toBe(2);

    const nonMatch = compareFingerprints(fpB, fpA);
    expect(nonMatch.isSuspectedParasite).toBe(false);
    expect(simhashHammingDistance(fpA.simhash64, fpB.simhash64)).toBeGreaterThan(0);
  });

  it("handles empty codebases safely", () => {
    const emptyFp = fingerprintCodebase([]);
    expect(emptyFp).toEqual({
      simhash64: "0000000000000000",
      winnowingHashes: [],
      fileCount: 0,
    });

    const comparison = compareFingerprints(emptyFp, emptyFp);
    expect(comparison.jaccardScore).toBe(0);
    expect(comparison.matchedFileCount).toBe(0);
    expect(comparison.isSuspectedParasite).toBe(false);
  });

  it("extracts 4 x 16-bit SimHash LSH buckets and avoids boilerplate false positives below 16 hashes", () => {
    const fpA = fingerprintCodebase(GAME_A_FILES);
    const buckets = extractSimHashBuckets(fpA.simhash64);
    expect(buckets).toHaveLength(4);
    expect(buckets[0]).toMatch(/^0:[0-9a-f]{4}$/);
    expect(buckets[3]).toMatch(/^3:[0-9a-f]{4}$/);

    // Tiny 10-hash boilerplate snippet (< 16 hashes) embedded in a larger project should not false-positive
    const smallBoilerplate = {
      path: "src/init_sdl.cpp",
      content: "int initWindow() { SDL_Init(SDL_INIT_VIDEO); return 0; }",
    };
    const res = compareCodebases(
      [smallBoilerplate, ...DISTINCT_GAME_B],
      [smallBoilerplate, ...GAME_A_FILES],
    );
    expect(res.isSuspectedParasite).toBe(false);
  });

  it("scales linearly on large files via O(N) Winnowing and guards computeSimHash64 token count", () => {
    const largeChunk =
      "void tickSystem(float dt) { velocity += accel * dt; position += velocity * dt; }\n";
    const largeContent = largeChunk.repeat(1800); // > 120k chars, > MAX_TOKENS_PER_FILE tokens
    const start = performance.now();
    const hashes = computeFileWinnowingHashes(largeContent);
    const simhash = computeSimHash64([{ path: "src/huge.cpp", content: largeContent }]);
    const elapsedMs = performance.now() - start;

    expect(hashes.length).toBeGreaterThan(0);
    expect(simhash).toMatch(/^[0-9a-f]{16}$/);
    expect(MAX_TOKENS_PER_FILE).toBeGreaterThan(0);
    expect(elapsedMs).toBeLessThan(2000);
  });
});

describe("Extension-Aware Comment Stripping (MED-19)", () => {
  it("preserves i--, #private, and #[derive(...)] in TypeScript, JavaScript, Rust, and default mode", () => {
    const tsSource = `
      class Counter {
        #private = 10;
        // decrement loop comment
        run(): number {
          let total = this.#private;
          for (let i = 5; i > 0; i--) { total += i; } /* block */
          return total;
        }
      }
    `;
    const strippedTs = stripComments(tsSource, "src/counter.ts");
    expect(strippedTs).toContain("#private = 10;");
    expect(strippedTs).toContain("this.#private;");
    expect(strippedTs).toContain("for (let i = 5; i > 0; i--) { total += i; }");
    expect(strippedTs).not.toContain("decrement loop comment");
    expect(strippedTs).not.toContain("block");

    // 1-arg default behaves safely like JS/C-style
    const strippedDefault = stripComments(tsSource);
    expect(strippedDefault).toContain("#private = 10;");
    expect(strippedDefault).toContain("i--) { total += i; }");

    const rustSource = `
      #[derive(Debug, Clone)]
      pub struct Player<'a> {
        pub name: &'a str,
      }
      // rust line comment
      /* rust block comment */
      pub fn dec(mut x: i32) -> i32 { x -= 1; /* -- */ x }
    `;
    const strippedRust = stripComments(rustSource, "src/player.rs");
    expect(strippedRust).toContain("#[derive(Debug, Clone)]");
    expect(strippedRust).toContain("pub struct Player<'a>");
    expect(strippedRust).toContain("&'a str");
    expect(strippedRust).not.toContain("rust line comment");
    expect(strippedRust).not.toContain("rust block comment");
  });

  it("strips # comments only in Python, Shell, YAML, Ruby, TOML, and GDScript while preserving strings", () => {
    const pySource = [
      "# Python header comment",
      "ratio = 10 // 3  # inline comment",
      'msg = "# keep inside string"',
    ].join("\n");
    const strippedPy = stripComments(pySource, "scripts/train.py");
    expect(strippedPy).not.toContain("Python header comment");
    expect(strippedPy).not.toContain("inline comment");
    expect(strippedPy).toContain("ratio = 10 // 3");
    expect(strippedPy).toContain('"# keep inside string"');

    for (const filePath of [
      "run.sh",
      "deploy.bash",
      "init.zsh",
      "config.yml",
      "config.yaml",
      "rakefile.rb",
      "Cargo.toml",
    ]) {
      const stripped = stripComments("key = 1 # strip me\nurl = https://example.com", filePath);
      expect(stripped, `Expected # stripped for ${filePath}`).not.toContain("strip me");
      expect(stripped, `Expected https:// preserved for ${filePath}`).toContain(
        "https://example.com",
      );
    }

    const gdSource = [
      "# gdscript hash comment",
      "// c-style comment",
      "var speed = 10 /* inline block */",
    ].join("\n");
    const strippedGd = stripComments(gdSource, "player.gd");
    expect(strippedGd).not.toContain("gdscript hash comment");
    expect(strippedGd).not.toContain("c-style comment");
    expect(strippedGd).not.toContain("inline block");
    expect(strippedGd).toContain("var speed = 10");
  });

  it("strips -- comments in SQL, Lua, and Haskell while preserving strings", () => {
    const luaSource = [
      "-- lua comment",
      'local s = "-- keep literal"',
      "local x = 42 -- trailing comment",
    ].join("\n");
    const strippedLua = stripComments(luaSource, "scripts/ai.lua");
    expect(strippedLua).not.toContain("lua comment");
    expect(strippedLua).not.toContain("trailing comment");
    expect(strippedLua).toContain('"-- keep literal"');
    expect(strippedLua).toContain("local x = 42");

    const sqlSource = [
      "-- sql comment",
      "/* block sql */",
      "SELECT '-- keep' FROM users WHERE id = 1; -- end",
    ].join("\n");
    const strippedSql = stripComments(sqlSource, "migrations/001.sql");
    expect(strippedSql).not.toContain("sql comment");
    expect(strippedSql).not.toContain("block sql");
    expect(strippedSql).not.toContain("end");
    expect(strippedSql).toContain("'-- keep'");

    const hsSource = "-- haskell comment\ninc x = x + 1 -- inline";
    const strippedHs = stripComments(hsSource, "Main.hs");
    expect(strippedHs).not.toContain("haskell comment");
    expect(strippedHs).not.toContain("inline");
    expect(strippedHs).toContain("inc x = x + 1");
  });

  it("passes filePath through fingerprinting so i-- and #private contribute to TS codebase fingerprints", () => {
    const fpDec = fingerprintCodebase([
      {
        path: "src/loop.ts",
        content: `
          export class Engine {
            #private = 100;
            tick(): number {
              let sum = this.#private;
              for (let i = 10; i > 0; i--) { sum += i * 2; }
              return sum;
            }
          }
        `,
      },
    ]);
    const fpInc = fingerprintCodebase([
      {
        path: "src/loop.ts",
        content: `
          export class Engine {
            #other = 100;
            tick(): number {
              let sum = this.#other;
              for (let i = 0; i < 10; i++) { sum += i * 3; }
              return sum;
            }
          }
        `,
      },
    ]);
    expect(fpDec.simhash64).not.toBe(fpInc.simhash64);
  });
});
