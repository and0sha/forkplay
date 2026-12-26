#!/usr/bin/env python3
"""Eyes of a Squirrel — Native Canopy Stealth & Foraging Mini-Game (v0.9.0).

Supports:
  --headless-check       Deterministic simulation verification for CI/tests.
  --play-seconds <N>     Timed simulation run for native process & telemetry tests.
  (default)              Interactive tkinter 2D canopy game (with headless fallback).
"""

from __future__ import annotations

import argparse
from dataclasses import dataclass, field
import json
import math
import random
import sys
import time


GAME_SLUG = "eyes-of-a-squirrel"
GAME_VERSION = "0.9.0"
ARENA_WIDTH = 720
ARENA_HEIGHT = 480


@dataclass
class Acorn:
    x: float
    y: float
    value: int = 25
    collected: bool = False


@dataclass
class OwlSentry:
    x: float
    y: float
    angle_rad: float
    angular_speed: float
    vision_range: float = 135.0
    fov_rad: float = 0.72

    def update(self, dt: float) -> None:
        self.angle_rad = (self.angle_rad + self.angular_speed * dt) % (2.0 * math.pi)

    def sees(self, px: float, py: float) -> bool:
        dx = px - self.x
        dy = py - self.y
        dist = math.hypot(dx, dy)
        if dist > self.vision_range or dist < 1e-6:
            return False
        target_angle = math.atan2(dy, dx)
        diff = abs((target_angle - self.angle_rad + math.pi) % (2.0 * math.pi) - math.pi)
        return diff <= (self.fov_rad * 0.5)


@dataclass
class CanopySimulation:
    seed: int = 42
    player_x: float = 80.0
    player_y: float = 400.0
    player_speed: float = 185.0
    score: int = 0
    acorns_collected: int = 0
    alerts: int = 0
    ticks: int = 0
    acorns: list[Acorn] = field(default_factory=list)
    owls: list[OwlSentry] = field(default_factory=list)
    _rng: random.Random = field(init=False, repr=False)
    _alert_cooldown: float = 0.0

    def __post_init__(self) -> None:
        self._rng = random.Random(self.seed)
        if not self.acorns:
            self.acorns = [
                Acorn(160.0, 320.0, 25),
                Acorn(320.0, 250.0, 30),
                Acorn(480.0, 180.0, 35),
                Acorn(610.0, 110.0, 50),
                Acorn(230.0, 130.0, 30),
                Acorn(560.0, 370.0, 40),
            ]
        if not self.owls:
            self.owls = [
                OwlSentry(290.0, 210.0, 0.2, 0.9),
                OwlSentry(500.0, 280.0, 2.4, -0.75),
            ]

    def _spawn_acorn(self) -> Acorn:
        return Acorn(
            x=float(self._rng.randint(60, ARENA_WIDTH - 60)),
            y=float(self._rng.randint(70, ARENA_HEIGHT - 60)),
            value=self._rng.choice([25, 30, 40, 50]),
        )

    def step(self, move_x: float, move_y: float, dt: float) -> dict[str, object]:
        self.ticks += 1
        mag = math.hypot(move_x, move_y)
        if mag > 1e-6:
            nx = move_x / mag
            ny = move_y / mag
            self.player_x = max(24.0, min(ARENA_WIDTH - 24.0, self.player_x + nx * self.player_speed * dt))
            self.player_y = max(48.0, min(ARENA_HEIGHT - 24.0, self.player_y + ny * self.player_speed * dt))

        for owl in self.owls:
            owl.update(dt)

        if self._alert_cooldown > 0.0:
            self._alert_cooldown = max(0.0, self._alert_cooldown - dt)

        detected = any(owl.sees(self.player_x, self.player_y) for owl in self.owls)
        if detected and self._alert_cooldown <= 0.0:
            self.alerts += 1
            self.score = max(0, self.score - 15)
            self._alert_cooldown = 1.0

        collected_now = 0
        for idx, acorn in enumerate(self.acorns):
            if not acorn.collected and math.hypot(acorn.x - self.player_x, acorn.y - self.player_y) <= 24.0:
                acorn.collected = True
                self.acorns_collected += 1
                self.score += acorn.value
                collected_now += 1
                self.acorns[idx] = self._spawn_acorn()

        return {
            "ticks": self.ticks,
            "score": self.score,
            "acornsCollected": self.acorns_collected,
            "collectedNow": collected_now,
            "alerts": self.alerts,
            "detected": detected,
        }

    def nearest_acorn_vector(self) -> tuple[float, float]:
        active = [a for a in self.acorns if not a.collected]
        if not active:
            return (0.0, 0.0)
        target = min(active, key=lambda a: math.hypot(a.x - self.player_x, a.y - self.player_y))
        return (target.x - self.player_x, target.y - self.player_y)


def run_headless_check() -> int:
    sim = CanopySimulation(seed=42)
    last_detected = False
    for _ in range(180):
        dx, dy = sim.nearest_acorn_vector()
        snap = sim.step(dx, dy, 1.0 / 30.0)
        last_detected = bool(snap["detected"])

    payload = {
        "ok": sim.acorns_collected >= 1 and sim.score > 0,
        "game": GAME_SLUG,
        "version": GAME_VERSION,
        "ticks": sim.ticks,
        "acornsCollected": sim.acorns_collected,
        "score": sim.score,
        "alerts": sim.alerts,
        "detected": last_detected,
    }
    print(json.dumps(payload), flush=True)
    return 0 if payload["ok"] else 1


def run_timed_simulation(seconds: float, verbose: bool = False) -> int:
    sim = CanopySimulation(seed=42)
    start = time.monotonic()
    dt = 0.05
    while (time.monotonic() - start) < seconds:
        dx, dy = sim.nearest_acorn_vector()
        sim.step(dx, dy, dt)
        if verbose and sim.ticks % 20 == 0:
            print(
                json.dumps(
                    {
                        "game": GAME_SLUG,
                        "ticks": sim.ticks,
                        "score": sim.score,
                        "acornsCollected": sim.acorns_collected,
                    }
                ),
                flush=True,
            )
        time.sleep(dt)

    print(
        json.dumps(
            {
                "ok": True,
                "game": GAME_SLUG,
                "version": GAME_VERSION,
                "elapsedSeconds": round(time.monotonic() - start, 3),
                "ticks": sim.ticks,
                "score": sim.score,
                "acornsCollected": sim.acorns_collected,
            }
        ),
        flush=True,
    )
    return 0


def run_interactive_tk() -> int:
    try:
        import tkinter as tk
    except Exception:
        return run_timed_simulation(3.0, verbose=True)

    try:
        root = tk.Tk()
    except tk.TclError:
        return run_timed_simulation(3.0, verbose=True)

    root.title("Eyes of a Squirrel — ForkPlay Native")
    root.geometry(f"{ARENA_WIDTH}x{ARENA_HEIGHT}")
    root.resizable(False, False)
    root.configure(bg="#25282c")

    sim = CanopySimulation(seed=42)
    pressed: set[str] = set()
    running = {"active": True}

    canvas = tk.Canvas(
        root,
        width=ARENA_WIDTH,
        height=ARENA_HEIGHT,
        bg="#19291f",
        highlightthickness=0,
    )
    canvas.pack(fill="both", expand=True)

    def on_key_press(event: tk.Event[tk.Misc]) -> None:
        key = event.keysym.lower()
        if key == "escape":
            running["active"] = False
            root.destroy()
            return
        pressed.add(key)

    def on_key_release(event: tk.Event[tk.Misc]) -> None:
        pressed.discard(event.keysym.lower())

    def on_close() -> None:
        running["active"] = False
        root.destroy()

    root.bind("<KeyPress>", on_key_press)
    root.bind("<KeyRelease>", on_key_release)
    root.protocol("WM_DELETE_WINDOW", on_close)

    def tick() -> None:
        if not running["active"]:
            return
        mx = 0.0
        my = 0.0
        if "a" in pressed or "left" in pressed:
            mx -= 1.0
        if "d" in pressed or "right" in pressed:
            mx += 1.0
        if "w" in pressed or "up" in pressed:
            my -= 1.0
        if "s" in pressed or "down" in pressed:
            my += 1.0

        snap = sim.step(mx, my, 1.0 / 30.0)
        canvas.delete("all")

        # Canopy grid lines
        for gx in range(0, ARENA_WIDTH, 48):
            canvas.create_line(gx, 36, gx, ARENA_HEIGHT, fill="#22372a")
        for gy in range(36, ARENA_HEIGHT, 48):
            canvas.create_line(0, gy, ARENA_WIDTH, gy, fill="#22372a")

        # HUD Bar
        canvas.create_rectangle(0, 0, ARENA_WIDTH, 36, fill="#25282c", outline="#3c4046")
        canvas.create_text(
            14,
            18,
            anchor="w",
            fill="#d4e8da",
            font=("Consolas", 11, "bold"),
            text=f"EYES OF A SQUIRREL v{GAME_VERSION} | SCORE {sim.score} | ACORNS {sim.acorns_collected} | ALERTS {sim.alerts}",
        )
        canvas.create_text(
            ARENA_WIDTH - 12,
            18,
            anchor="e",
            fill="#ffd400",
            font=("Consolas", 10),
            text="WASD/ARROWS · ESC EXIT",
        )

        # Owl vision cones
        for owl in sim.owls:
            a1 = owl.angle_rad - owl.fov_rad * 0.5
            a2 = owl.angle_rad + owl.fov_rad * 0.5
            x1 = owl.x + math.cos(a1) * owl.vision_range
            y1 = owl.y + math.sin(a1) * owl.vision_range
            x2 = owl.x + math.cos(a2) * owl.vision_range
            y2 = owl.y + math.sin(a2) * owl.vision_range
            cone_color = "#6b1f29" if snap["detected"] else "#3b4728"
            canvas.create_polygon(owl.x, owl.y, x1, y1, x2, y2, fill=cone_color, outline="#eab800")
            canvas.create_oval(owl.x - 11, owl.y - 11, owl.x + 11, owl.y + 11, fill="#f2f2ee", outline="#181a1d", width=2)
            canvas.create_oval(owl.x - 4, owl.y - 4, owl.x + 4, owl.y + 4, fill="#c93b00", outline="")

        # Acorns
        for acorn in sim.acorns:
            if acorn.collected:
                continue
            canvas.create_oval(
                acorn.x - 8,
                acorn.y - 8,
                acorn.x + 8,
                acorn.y + 8,
                fill="#ffd400",
                outline="#7a2200",
                width=2,
            )

        # Squirrel player
        px, py = sim.player_x, sim.player_y
        squirrel_fill = "#ff4d4d" if snap["detected"] else "#c93b00"
        canvas.create_oval(px - 14, py - 10, px + 4, py + 12, fill="#a33000", outline="#181a1d", width=2)
        canvas.create_oval(px - 10, py - 11, px + 11, py + 10, fill=squirrel_fill, outline="#f2f2ee", width=2)
        canvas.create_oval(px + 2, py - 5, px + 6, py - 1, fill="#f2f2ee", outline="")

        root.after(33, tick)

    root.after(33, tick)
    root.mainloop()
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Eyes of a Squirrel Native Game")
    parser.add_argument("--headless-check", action="store_true", help="Run deterministic simulation check and exit")
    parser.add_argument("--play-seconds", type=float, default=None, help="Run headless timed simulation for N seconds")
    parser.add_argument("--verbose", action="store_true", help="Print periodic simulation telemetry")
    args = parser.parse_args(argv)

    if args.headless_check:
        return run_headless_check()
    if args.play_seconds is not None:
        if args.play_seconds < 0 or args.play_seconds > 3600:
            print("Invalid --play-seconds range (0..3600)", file=sys.stderr)
            return 2
        return run_timed_simulation(args.play_seconds, verbose=args.verbose)
    return run_interactive_tk()


if __name__ == "__main__":
    raise SystemExit(main())
