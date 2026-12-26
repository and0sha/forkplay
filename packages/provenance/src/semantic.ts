export const EMBEDDING_DIM = 256;
export const CONCEPT_AXES_DIM = 96;
export const LEXICAL_HASH_DIM = EMBEDDING_DIM - CONCEPT_AXES_DIM; // 160
export const LOCAL_EMBEDDING_MODEL = "forkplay-bilingual-concept-hash-v1";

export type ConceptCategory =
  "genre" | "atmosphere" | "visual" | "mechanic" | "multiplayer" | "narrative" | "tech";

export interface ConceptAxis {
  id: string;
  index: number;
  label: string;
  category: ConceptCategory;
  enTerms: readonly string[];
  ruTerms: readonly string[];
  neighbors?: ReadonlyArray<{ id: string; weight: number }>;
}

interface RawConceptDef {
  id: string;
  label: string;
  category: ConceptCategory;
  enTerms: readonly string[];
  ruTerms: readonly string[];
  neighbors?: ReadonlyArray<{ id: string; weight: number }>;
}

const RAW_CONCEPT_DEFS: readonly RawConceptDef[] = [
  // --------------------------------------------------------------------------
  // 1. Genres (18 axes: 0..17)
  // --------------------------------------------------------------------------
  {
    id: "metroidvania_platformer",
    label: "Metroidvania & Platformer",
    category: "genre",
    enTerms: [
      "metroidvania",
      "platformer",
      "side-scroller",
      "sidescroller",
      "jump",
      "dash",
      "wall-jump",
      "exploration",
      "backtracking",
    ],
    ruTerms: ["метроидвания", "платформер", "прыжки", "рывок", "исследование", "сайдскроллер"],
    neighbors: [
      { id: "dark_gothic_subterranean", weight: 0.22 },
      { id: "camera_2d_side", weight: 0.2 },
      { id: "grappling_mobility", weight: 0.18 },
    ],
  },
  {
    id: "roguelike_procedural",
    label: "Roguelike & Procedural",
    category: "genre",
    enTerms: [
      "roguelike",
      "roguelite",
      "procedural",
      "permadeath",
      "dungeon-crawl",
      "run",
      "seed",
      "randomized",
    ],
    ruTerms: ["рогалик", "роглайк", "роглайт", "процедурный", "случайный", "забег", "пермасмерть"],
    neighbors: [
      { id: "dark_gothic_subterranean", weight: 0.2 },
      { id: "progression_unlocks", weight: 0.18 },
    ],
  },
  {
    id: "soulslike_hardcore",
    label: "Soulslike & Hardcore",
    category: "genre",
    enTerms: [
      "soulslike",
      "souls",
      "stamina",
      "parry",
      "dodge",
      "boss",
      "hardcore",
      "unforgiving",
      "punishing",
    ],
    ruTerms: ["соулслайк", "выносливость", "парирование", "босс", "сложный", "хардкор", "перекат"],
    neighbors: [
      { id: "combat_stamina_hitbox", weight: 0.28 },
      { id: "dark_gothic_subterranean", weight: 0.24 },
      { id: "boss_rush_encounters", weight: 0.2 },
    ],
  },
  {
    id: "action_combat",
    label: "Action & Combat",
    category: "genre",
    enTerms: [
      "action",
      "combat",
      "hack-and-slash",
      "melee",
      "slash",
      "shooter",
      "battle",
      "brawler",
      "fight",
    ],
    ruTerms: ["экшен", "экшн", "боевка", "сражение", "бой", "шутер", "драка", "рубка"],
    neighbors: [
      { id: "fast_kinetic_intense", weight: 0.22 },
      { id: "combat_stamina_hitbox", weight: 0.2 },
    ],
  },
  {
    id: "rpg_progression",
    label: "RPG & Progression",
    category: "genre",
    enTerms: [
      "rpg",
      "roleplay",
      "leveling",
      "skill-tree",
      "loot",
      "stats",
      "quest",
      "build",
      "character",
    ],
    ruTerms: ["рпг", "ролевая", "прокачка", "лут", "квест", "навыки", "персонаж"],
    neighbors: [
      { id: "inventory_grid_craft", weight: 0.2 },
      { id: "progression_unlocks", weight: 0.2 },
    ],
  },
  {
    id: "strategy_tactics",
    label: "Strategy & Tactics",
    category: "genre",
    enTerms: ["strategy", "tactics", "tactical", "turn-based", "rts", "grid", "command", "squad"],
    ruTerms: ["стратегия", "тактика", "тактический", "пошаговый", "юнит", "карта", "отряд"],
    neighbors: [{ id: "tactical_cold_precise", weight: 0.22 }],
  },
  {
    id: "puzzle_logic",
    label: "Puzzle & Logic",
    category: "genre",
    enTerms: ["puzzle", "logic", "riddle", "maze", "deduce", "solve", "brainteaser", "contraption"],
    ruTerms: ["головоломка", "пазл", "логика", "загадка", "лабиринт", "ребус"],
    neighbors: [
      { id: "minimalist_zen", weight: 0.18 },
      { id: "physics_gravity_momentum", weight: 0.18 },
    ],
  },
  {
    id: "sandbox_building",
    label: "Sandbox & Building",
    category: "genre",
    enTerms: [
      "sandbox",
      "building",
      "builder",
      "craft",
      "creative",
      "terrain",
      "terraforming",
      "worldgen",
      "planet",
      "planets",
      "mini-planet",
      "island",
      "islands",
      "biome",
      "brush",
    ],
    ruTerms: [
      "песочница",
      "строительство",
      "крафт",
      "стройка",
      "генерация мира",
      "планета",
      "планеты",
      "мини-планет",
      "конструктор",
      "остров",
      "кисть",
    ],
    neighbors: [
      { id: "voxel_raymarch_shader", weight: 0.22 },
      { id: "destructible_world", weight: 0.2 },
    ],
  },
  {
    id: "survival_resource",
    label: "Survival & Resource Management",
    category: "genre",
    enTerms: ["survival", "hunger", "shelter", "gather", "scarcity", "harsh", "scavenge"],
    ruTerms: ["выживание", "ресурсы", "убежище", "голод", "добыча"],
    neighbors: [
      { id: "post_apocalyptic_ruin", weight: 0.2 },
      { id: "inventory_grid_craft", weight: 0.18 },
    ],
  },
  {
    id: "horror_stealth",
    label: "Horror & Stealth",
    category: "genre",
    enTerms: ["horror", "dread", "stalker", "hide", "fear", "creepy", "eerie", "terror"],
    ruTerms: ["хоррор", "ужасы", "страх", "прятаться", "жуткий", "мрак"],
    neighbors: [
      { id: "stealth_lineofsight", weight: 0.25 },
      { id: "dark_gothic_subterranean", weight: 0.22 },
    ],
  },
  {
    id: "simulation_tycoon",
    label: "Simulation & Automation",
    category: "genre",
    enTerms: [
      "simulation",
      "sim",
      "management",
      "colony",
      "factory",
      "automation",
      "tycoon",
      "logistics",
    ],
    ruTerms: ["симулятор", "менеджмент", "колония", "завод", "автоматизация", "логистика"],
    neighbors: [{ id: "economy_trading_market", weight: 0.22 }],
  },
  {
    id: "racing_vehicular",
    label: "Racing & Vehicular",
    category: "genre",
    enTerms: ["racing", "drift", "speed", "vehicle", "ship", "flight", "cockpit", "track"],
    ruTerms: ["гонки", "дрифт", "скорость", "машина", "корабль", "полет", "трасса"],
    neighbors: [{ id: "fast_kinetic_intense", weight: 0.22 }],
  },
  {
    id: "rhythm_music",
    label: "Rhythm & Music",
    category: "genre",
    enTerms: ["rhythm", "beat", "tempo", "music", "groove", "melody", "audio-driven"],
    ruTerms: ["ритм", "музыка", "бит", "темп", "мелодия"],
    neighbors: [{ id: "audio_synth_dsp", weight: 0.25 }],
  },
  {
    id: "card_deckbuilder",
    label: "Card & Deckbuilder",
    category: "genre",
    enTerms: ["deckbuilder", "card", "deck", "synergy", "draft", "hand", "roguelike-deck"],
    ruTerms: ["карточный", "колода", "карты", "синергия", "декбилдер"],
    neighbors: [{ id: "strategy_tactics", weight: 0.2 }],
  },
  {
    id: "bullet_hell_arcade",
    label: "Bullet Hell & Arcade",
    category: "genre",
    enTerms: ["bullet-hell", "shmup", "arcade", "wave", "score", "dodging", "twin-stick"],
    ruTerms: ["аркада", "пулевой ад", "волны", "шутемап", "рекорд"],
    neighbors: [{ id: "fast_kinetic_intense", weight: 0.24 }],
  },
  {
    id: "tower_defense",
    label: "Tower Defense",
    category: "genre",
    enTerms: ["tower-defense", "turret", "chokepoint", "lane", "defend", "base-defense"],
    ruTerms: ["башенная защита", "турель", "оборона", "волны врагов"],
    neighbors: [{ id: "strategy_tactics", weight: 0.22 }],
  },
  {
    id: "visual_novel_story",
    label: "Visual Novel & Interactive Fiction",
    category: "genre",
    enTerms: ["visual-novel", "story-rich", "narrative", "interactive-fiction", "lore-rich"],
    ruTerms: ["новелла", "визуальная новелла", "сюжетный", "интерактивное кино"],
    neighbors: [{ id: "dialogue_branching_choice", weight: 0.28 }],
  },
  {
    id: "fighting_arena",
    label: "Fighting & Arena Duel",
    category: "genre",
    enTerms: ["fighting", "arena", "duel", "versus", "frame-data", "brawler"],
    ruTerms: ["файтинг", "арена", "дуэль", "поединок"],
    neighbors: [
      { id: "pvp_competitive", weight: 0.24 },
      { id: "action_combat", weight: 0.2 },
    ],
  },

  // --------------------------------------------------------------------------
  // 2. Atmospheres & Moods (16 axes: 18..33)
  // --------------------------------------------------------------------------
  {
    id: "dark_gothic_subterranean",
    label: "Dark, Gothic & Subterranean",
    category: "atmosphere",
    enTerms: [
      "dark",
      "hollow",
      "shadow",
      "subterranean",
      "underground",
      "abyss",
      "dungeon",
      "cavern",
      "gloom",
      "gothic",
      "crypt",
      "bleak",
    ],
    ruTerms: [
      "мрачный",
      "подземелье",
      "подземный",
      "тьма",
      "бездна",
      "темный",
      "готический",
      "пещера",
      "склеп",
      "сумрачный",
    ],
    neighbors: [
      { id: "metroidvania_platformer", weight: 0.2 },
      { id: "soulslike_hardcore", weight: 0.2 },
      { id: "lighting_shadow_dynamic", weight: 0.18 },
    ],
  },
  {
    id: "cyberpunk_neon_synth",
    label: "Cyberpunk, Neon & Synthwave",
    category: "atmosphere",
    enTerms: [
      "cyberpunk",
      "neon",
      "synth",
      "synthwave",
      "futuristic",
      "2099",
      "dystopia",
      "chrome",
      "cyber",
      "laser",
    ],
    ruTerms: ["киберпанк", "неон", "неоновый", "синт", "синтвейв", "будущее", "антиутопия", "хром"],
    neighbors: [
      { id: "crt_glitch_scanline", weight: 0.25 },
      { id: "corporate_dystopia_hack", weight: 0.22 },
      { id: "action_combat", weight: 0.15 },
    ],
  },
  {
    id: "cozy_ambient_nocturnal",
    label: "Cozy, Ambient & Nocturnal",
    category: "atmosphere",
    enTerms: [
      "cozy",
      "chill",
      "nocturnal",
      "night",
      "calm",
      "ambient",
      "atmospheric",
      "lonely",
      "solitude",
      "quiet",
      "gentle",
    ],
    ruTerms: [
      "уютный",
      "ночной",
      "ночь",
      "спокойный",
      "атмосферный",
      "одиночество",
      "тихий",
      "эмбиент",
    ],
    neighbors: [{ id: "melancholic_poetic", weight: 0.22 }],
  },
  {
    id: "retro_pixel_nostalgic",
    label: "Retro & Nostalgic",
    category: "atmosphere",
    enTerms: ["retro", "8-bit", "16-bit", "chiptune", "classic", "old-school", "nostalgic"],
    ruTerms: ["ретро", "ностальгия", "классический", "олдскул", "чиптюн"],
    neighbors: [{ id: "pixel_art_sprite", weight: 0.25 }],
  },
  {
    id: "cosmic_scifi_space",
    label: "Cosmic & Sci-Fi",
    category: "atmosphere",
    enTerms: ["space", "cosmic", "sci-fi", "scifi", "void", "star", "orbit", "nebula", "alien"],
    ruTerms: ["космос", "космический", "фантастика", "пустота", "звезда", "галактика", "орбита"],
    neighbors: [{ id: "isolation_deep_expedition", weight: 0.2 }],
  },
  {
    id: "mythic_fantasy_arcane",
    label: "Mythic Fantasy & Arcane",
    category: "atmosphere",
    enTerms: ["fantasy", "mythic", "arcane", "magic", "spell", "rune", "ancient", "kingdom"],
    ruTerms: ["фэнтези", "магия", "заклинание", "руна", "древний", "миф", "волшебство"],
    neighbors: [{ id: "rpg_progression", weight: 0.18 }],
  },
  {
    id: "industrial_mechanical",
    label: "Industrial & Mechanical",
    category: "atmosphere",
    enTerms: [
      "industrial",
      "steel",
      "iron",
      "gear",
      "piston",
      "steam",
      "brutalist",
      "foundry",
      "forge",
    ],
    ruTerms: ["индустриальный", "сталь", "железо", "железный", "механизм", "шестерня", "кузница"],
    neighbors: [{ id: "clockwork_automata", weight: 0.2 }],
  },
  {
    id: "surreal_dreamlike",
    label: "Surreal & Abstract",
    category: "atmosphere",
    enTerms: ["surreal", "dream", "abstract", "psychedelic", "liminal", "weird", "illusion"],
    ruTerms: ["сюрреализм", "сон", "абстрактный", "странный", "иллюзия", "лиминальный"],
    neighbors: [{ id: "portal_space_folding", weight: 0.2 }],
  },
  {
    id: "minimalist_zen",
    label: "Minimalist & Zen",
    category: "atmosphere",
    enTerms: ["minimalist", "minimal", "zen", "clean", "monochrome", "geometric", "pure"],
    ruTerms: ["минимализм", "минималистичный", "дзен", "монохром", "геометрический", "чистый"],
    neighbors: [{ id: "puzzle_logic", weight: 0.2 }],
  },
  {
    id: "post_apocalyptic_ruin",
    label: "Post-Apocalyptic & Ruin",
    category: "atmosphere",
    enTerms: ["apocalypse", "post-apocalyptic", "ruin", "wasteland", "decay", "ash", "remnant"],
    ruTerms: ["постапокалипсис", "руины", "пустошь", "пепел", "разруха"],
    neighbors: [{ id: "survival_resource", weight: 0.2 }],
  },
  {
    id: "nature_botanical",
    label: "Nature & Botanical",
    category: "atmosphere",
    enTerms: [
      "nature",
      "forest",
      "organic",
      "flora",
      "wind",
      "moss",
      "garden",
      "squirrel",
      "oak",
      "trees",
      "canopy",
      "autumn",
    ],
    ruTerms: [
      "природа",
      "лес",
      "ветер",
      "мох",
      "сад",
      "флора",
      "белка",
      "белки",
      "деревья",
      "дуб",
      "осень",
    ],
    neighbors: [{ id: "ecology_climate_terra", weight: 0.24 }],
  },
  {
    id: "noir_detective",
    label: "Noir & Detective Mystery",
    category: "atmosphere",
    enTerms: ["noir", "detective", "mystery", "rain", "crime", "clue", "investigation"],
    ruTerms: ["нуар", "детектив", "тайна", "дождь", "расследование", "улики"],
    neighbors: [{ id: "cozy_ambient_nocturnal", weight: 0.16 }],
  },
  {
    id: "fast_kinetic_intense",
    label: "Fast, Kinetic & Intense",
    category: "atmosphere",
    enTerms: ["fast", "frantic", "intense", "adrenaline", "rush", "high-speed", "rapid", "kinetic"],
    ruTerms: ["быстрый", "динамичный", "адреналин", "ураганный", "стремительный"],
    neighbors: [{ id: "action_combat", weight: 0.2 }],
  },
  {
    id: "melancholic_poetic",
    label: "Melancholic & Poetic",
    category: "atmosphere",
    enTerms: ["melancholy", "melancholic", "bittersweet", "poetic", "elegy", "sorrow"],
    ruTerms: ["меланхолия", "меланхоличный", "поэтичный", "грустный", "элегия"],
    neighbors: [{ id: "cozy_ambient_nocturnal", weight: 0.22 }],
  },
  {
    id: "humorous_absurd",
    label: "Humorous & Satirical",
    category: "atmosphere",
    enTerms: ["funny", "comedy", "absurd", "parody", "satire", "whimsical", "quirky"],
    ruTerms: ["юмор", "комедия", "абсурд", "пародия", "сатира", "веселый"],
  },
  {
    id: "tactical_cold_precise",
    label: "Cold, Clinical & Precise",
    category: "atmosphere",
    enTerms: ["cold", "clinical", "precise", "surgical", "calculated", "methodical"],
    ruTerms: ["холодный", "точный", "расчетливый", "методичный"],
    neighbors: [{ id: "strategy_tactics", weight: 0.22 }],
  },

  // --------------------------------------------------------------------------
  // 3. Visual & Rendering Styles (14 axes: 34..47)
  // --------------------------------------------------------------------------
  {
    id: "voxel_raymarch_shader",
    label: "Voxel, Raymarched & Shaders",
    category: "visual",
    enTerms: [
      "voxel",
      "raymarch",
      "raymarched",
      "raytraced",
      "gi",
      "global-illumination",
      "shader",
      "sdf",
      "compute",
    ],
    ruTerms: ["воксель", "воксельный", "шейдер", "трассировка", "лучи", "освещение"],
    neighbors: [
      { id: "shader_compute_gpu", weight: 0.28 },
      { id: "rust_wgpu_systems", weight: 0.22 },
      { id: "destructible_world", weight: 0.16 },
    ],
  },
  {
    id: "pixel_art_sprite",
    label: "Pixel Art & Sprites",
    category: "visual",
    enTerms: ["pixel", "pixel-art", "sprite", "tilemap", "tileset", "palette", "2d-art"],
    ruTerms: ["пиксель", "пиксельный", "пиксель-арт", "спрайт", "тайлы", "палитра"],
    neighbors: [{ id: "retro_pixel_nostalgic", weight: 0.22 }],
  },
  {
    id: "crt_glitch_scanline",
    label: "CRT, Bloom & Glitch",
    category: "visual",
    enTerms: ["crt", "scanline", "vhs", "glitch", "bloom", "phosphor", "post-processing"],
    ruTerms: ["элт", "глитч", "блум", "помехи", "сканлайн", "аналоговый"],
    neighbors: [{ id: "cyberpunk_neon_synth", weight: 0.24 }],
  },
  {
    id: "lowpoly_stylized_3d",
    label: "Low-Poly & Stylized 3D",
    category: "visual",
    enTerms: [
      "low-poly",
      "lowpoly",
      "stylized",
      "cel-shaded",
      "cel",
      "toon",
      "pastel",
      "miniature",
      "toy",
      "3d",
      "mesh",
    ],
    ruTerms: [
      "лоуполи",
      "стилизованный",
      "мультяшный",
      "полигональный",
      "пастельный",
      "миниатюра",
      "игрушечный",
      "3д",
    ],
  },
  {
    id: "isometric_topdown",
    label: "Isometric & Top-Down",
    category: "visual",
    enTerms: ["isometric", "top-down", "topdown", "orthographic", "diorama"],
    ruTerms: ["изометрия", "изометрический", "вид сверху", "диорама"],
  },
  {
    id: "handdrawn_ink_sketch",
    label: "Hand-Drawn & Painterly",
    category: "visual",
    enTerms: [
      "hand-drawn",
      "ink",
      "sketch",
      "watercolor",
      "painterly",
      "illustrated",
      "anime",
      "sunset",
      "whale",
      "splash",
      "wave",
      "waves",
      "redraw",
    ],
    ruTerms: [
      "рисованный",
      "чернила",
      "акварель",
      "скетч",
      "ручная рисовка",
      "аниме",
      "закат",
      "кит",
      "кита",
      "волны",
      "всплеск",
      "аркада",
    ],
  },
  {
    id: "wireframe_vector",
    label: "Wireframe & Vector",
    category: "visual",
    enTerms: ["wireframe", "vector", "neon-lines", "oscilloscope", "polyline"],
    ruTerms: ["каркас", "векторный", "линии", "осциллограф"],
  },
  {
    id: "photoreal_pbr",
    label: "PBR & Realistic Lighting",
    category: "visual",
    enTerms: ["pbr", "realistic", "physically-based", "reflections", "high-fidelity"],
    ruTerms: ["реалистичный", "отражения", "фотореализм"],
  },
  {
    id: "ascii_terminal",
    label: "ASCII & Terminal UI",
    category: "visual",
    enTerms: ["ascii", "terminal", "console", "text-mode", "tty", "ansi"],
    ruTerms: ["терминал", "текстовый", "консоль", "символьный"],
  },
  {
    id: "lighting_shadow_dynamic",
    label: "Dynamic Shadows & Volumetrics",
    category: "visual",
    enTerms: ["shadow", "volumetric", "dynamic-lighting", "torch", "fog", "silhouette"],
    ruTerms: ["тень", "тени", "объемный свет", "туман", "факел", "силуэт"],
    neighbors: [{ id: "dark_gothic_subterranean", weight: 0.2 }],
  },
  {
    id: "procedural_art_gen",
    label: "Generative & Fractal Visuals",
    category: "visual",
    enTerms: ["generative", "fractal", "noise", "shader-art", "procedural-visual"],
    ruTerms: ["генеративный", "фрактал", "шум", "алгоритмический"],
  },
  {
    id: "camera_2d_side",
    label: "2D Side-View & Parallax",
    category: "visual",
    enTerms: ["2d", "side-view", "parallax", "camera2d", "tile"],
    ruTerms: ["2д", "параллакс", "вид сбоку", "двухмерный"],
    neighbors: [{ id: "metroidvania_platformer", weight: 0.2 }],
  },
  {
    id: "first_person_immersive",
    label: "First-Person Perspective",
    category: "visual",
    enTerms: ["first-person", "fps", "immersive-sim", "fov", "viewmodel"],
    ruTerms: ["от первого лица", "погружение", "шутер от первого лица"],
  },
  {
    id: "third_person_over",
    label: "Third-Person Perspective",
    category: "visual",
    enTerms: ["third-person", "over-shoulder", "follow-cam"],
    ruTerms: ["от третьего лица", "камера за спиной"],
  },

  // --------------------------------------------------------------------------
  // 4. Mechanics & Systems (16 axes: 48..63)
  // --------------------------------------------------------------------------
  {
    id: "time_memory_temporal",
    label: "Time, Memory & Temporal Mechanics",
    category: "mechanic",
    enTerms: [
      "time",
      "delay",
      "delayed",
      "time-delayed",
      "loop",
      "memory",
      "temporal",
      "rewind",
      "clock",
      "schedule",
      "timeline",
    ],
    ruTerms: ["время", "память", "петля", "отложенный", "хроно", "перемотка", "расписание"],
    neighbors: [{ id: "modding_ai_agent_opensource", weight: 0.16 }],
  },
  {
    id: "physics_gravity_momentum",
    label: "Physics, Gravity & Optics",
    category: "mechanic",
    enTerms: [
      "physics",
      "gravity",
      "momentum",
      "velocity",
      "bounce",
      "mirror",
      "light",
      "reflection",
      "optics",
      "rigidbody",
    ],
    ruTerms: ["физика", "гравитация", "инерция", "свет", "зеркало", "импульс", "отскок", "оптика"],
    neighbors: [{ id: "puzzle_logic", weight: 0.18 }],
  },
  {
    id: "combat_stamina_hitbox",
    label: "Stamina, Hitboxes & Precision Combat",
    category: "mechanic",
    enTerms: ["stamina", "hitbox", "iframe", "dodge-roll", "poise", "combo", "parry"],
    ruTerms: ["выносливость", "хитбокс", "уклонение", "комбо", "парирование"],
    neighbors: [{ id: "soulslike_hardcore", weight: 0.24 }],
  },
  {
    id: "stealth_lineofsight",
    label: "Stealth, Noise & Line-of-Sight",
    category: "mechanic",
    enTerms: ["stealth", "noise", "vision-cone", "patrol", "distraction", "sneak"],
    ruTerms: ["стелс", "скрытность", "шум", "обзор", "патруль", "красться"],
    neighbors: [{ id: "horror_stealth", weight: 0.24 }],
  },
  {
    id: "economy_trading_market",
    label: "Economy, Trading & Markets",
    category: "mechanic",
    enTerms: ["economy", "trade", "market", "currency", "merchant", "supply", "demand"],
    ruTerms: ["экономика", "торговля", "рынок", "торговец", "спрос"],
    neighbors: [{ id: "simulation_tycoon", weight: 0.2 }],
  },
  {
    id: "dialogue_branching_choice",
    label: "Branching Dialogue & Choices",
    category: "mechanic",
    enTerms: ["dialogue", "branching", "choice", "consequence", "faction-rep", "ending"],
    ruTerms: ["диалог", "выбор", "ветвление", "последствия", "концовка"],
    neighbors: [{ id: "visual_novel_story", weight: 0.25 }],
  },
  {
    id: "destructible_world",
    label: "Destructible Environment",
    category: "mechanic",
    enTerms: ["destructible", "destruction", "breakable", "debris", "collapse", "carve"],
    ruTerms: ["разрушаемый", "разрушение", "обломки", "разрушаемость"],
    neighbors: [{ id: "voxel_raymarch_shader", weight: 0.22 }],
  },
  {
    id: "fluid_fire_simulation",
    label: "Cellular, Fluid & Underwater Sim",
    category: "mechanic",
    enTerms: [
      "fluid",
      "cellular",
      "falling-sand",
      "water",
      "fire",
      "elemental",
      "underwater",
      "coral",
      "reef",
      "turtle",
      "sea",
      "ocean",
      "marine",
      "caustic",
      "caustics",
    ],
    ruTerms: [
      "жидкость",
      "песок",
      "огонь",
      "вода",
      "клеточный автомат",
      "подводный",
      "кораллы",
      "коралловый",
      "риф",
      "черепаха",
      "море",
      "океан",
      "каустики",
    ],
  },
  {
    id: "boss_rush_encounters",
    label: "Boss Encounters & Patterns",
    category: "mechanic",
    enTerms: ["boss", "boss-rush", "phase", "pattern", "encounter", "synchronized"],
    ruTerms: ["босс", "боссы", "фазы", "паттерн", "схватка"],
    neighbors: [{ id: "soulslike_hardcore", weight: 0.2 }],
  },
  {
    id: "grappling_mobility",
    label: "Grappling, Parkour & Mobility",
    category: "mechanic",
    enTerms: ["grapple", "hook", "swing", "parkour", "climb", "wall-run", "double-jump"],
    ruTerms: ["крюк", "паркур", "мобильность", "лазание", "двойной прыжок"],
    neighbors: [{ id: "metroidvania_platformer", weight: 0.2 }],
  },
  {
    id: "telemetry_analytics",
    label: "Replay, Speedrun & Telemetry",
    category: "mechanic",
    enTerms: ["telemetry", "replay", "ghost", "speedrun", "timer", "benchmark"],
    ruTerms: ["телеметрия", "повтор", "спидран", "таймер", "призрак"],
  },
  {
    id: "inventory_grid_craft",
    label: "Inventory, Blueprints & Crafting",
    category: "mechanic",
    enTerms: ["inventory", "recipe", "blueprint", "fuse", "workbench", "crafting"],
    ruTerms: ["инвентарь", "рецепт", "чертеж", "верстак", "сборка"],
  },
  {
    id: "ai_behavior_companion",
    label: "AI Companions & Emergent NPCs",
    category: "mechanic",
    enTerms: ["companion", "npc", "behavior-tree", "emergent", "autonomous", "bots"],
    ruTerms: ["напарник", "нпс", "поведение", "искусственный интеллект", "боты"],
  },
  {
    id: "sound_echolocation",
    label: "Sound, Echo & Acoustic Gameplay",
    category: "mechanic",
    enTerms: ["sound", "echo", "acoustic", "sonar", "audio-cue", "listening"],
    ruTerms: ["звук", "эхо", "акустика", "сонар", "эхолокация"],
  },
  {
    id: "portal_space_folding",
    label: "Portals & Non-Euclidean Space",
    category: "mechanic",
    enTerms: ["portal", "warp", "dimension", "fold", "non-euclidean", "shift"],
    ruTerms: ["портал", "измерение", "сдвиг", "неевклидов"],
    neighbors: [{ id: "surreal_dreamlike", weight: 0.2 }],
  },
  {
    id: "progression_unlocks",
    label: "Meta-Progression & Unlocks",
    category: "mechanic",
    enTerms: ["unlock", "meta-progression", "mastery", "upgrade", "relic", "talent"],
    ruTerms: ["прогрессия", "улучшение", "реликвия", "разблокировка"],
    neighbors: [{ id: "roguelike_procedural", weight: 0.18 }],
  },

  // --------------------------------------------------------------------------
  // 5. Multiplayer & Social Modes (8 axes: 64..71)
  // --------------------------------------------------------------------------
  {
    id: "coop_multiplayer_rollback",
    label: "Co-op & Rollback Multiplayer",
    category: "multiplayer",
    enTerms: [
      "coop",
      "co-op",
      "multiplayer",
      "rollback",
      "netcode",
      "sync",
      "party",
      "shared",
      "two-player",
      "team",
    ],
    ruTerms: [
      "кооп",
      "кооператив",
      "кооперативный",
      "мультиплеер",
      "сетевой",
      "совместный",
      "вдвоем",
      "команда",
    ],
    neighbors: [{ id: "netcode_deterministic", weight: 0.28 }],
  },
  {
    id: "pvp_competitive",
    label: "Competitive PvP",
    category: "multiplayer",
    enTerms: ["pvp", "competitive", "ranked", "matchmaking", "tournament", "versus"],
    ruTerms: ["пвп", "соревновательный", "турнир", "матч", "рейтинговый"],
    neighbors: [{ id: "fighting_arena", weight: 0.2 }],
  },
  {
    id: "async_ghost_social",
    label: "Async Social & Leaderboards",
    category: "multiplayer",
    enTerms: ["async", "asynchronous", "leaderboard", "ghost-data", "messages"],
    ruTerms: ["асинхронный", "таблица лидеров", "сообщения"],
  },
  {
    id: "mmo_persistent_world",
    label: "Persistent World & MMO",
    category: "multiplayer",
    enTerms: ["mmo", "persistent", "server", "guild", "shard", "online-world"],
    ruTerms: ["ммо", "сервер", "гильдия", "онлайн мир"],
  },
  {
    id: "couch_local_splitscreen",
    label: "Local Co-op & Splitscreen",
    category: "multiplayer",
    enTerms: ["local-coop", "couch", "splitscreen", "shared-screen", "gamepad"],
    ruTerms: ["локальный", "сплитскрин", "на одном экране", "геймпад"],
    neighbors: [{ id: "coop_multiplayer_rollback", weight: 0.22 }],
  },
  {
    id: "mod_community_sharing",
    label: "Community Levels & Workshop",
    category: "multiplayer",
    enTerms: ["workshop", "level-editor", "custom-map", "user-generated", "community"],
    ruTerms: ["редактор уровней", "сообщество", "пользовательские карты", "мастерская"],
    neighbors: [{ id: "modding_ai_agent_opensource", weight: 0.22 }],
  },
  {
    id: "patron_crowdfunded",
    label: "Patronage & Crowdfunded",
    category: "multiplayer",
    enTerms: ["patron", "crowdfunded", "bounty", "roadmap", "revenue-split", "splits"],
    ruTerms: ["патрон", "краудфандинг", "баунти", "донат", "поддержка"],
  },
  {
    id: "crossplay_web_wasm",
    label: "Web, WASM & Browser Play",
    category: "multiplayer",
    enTerms: ["browser", "web", "wasm", "webgpu", "webgl", "instant-play"],
    ruTerms: ["браузер", "веб", "веб-версия"],
  },

  // --------------------------------------------------------------------------
  // 6. Narrative & Themes (10 axes: 72..81)
  // --------------------------------------------------------------------------
  {
    id: "corporate_dystopia_hack",
    label: "Corporate Dystopia & Hacking",
    category: "narrative",
    enTerms: ["hacker", "megacorp", "surveillance", "rebellion", "breach", "firewall"],
    ruTerms: ["хакер", "мегакорпорация", "слежка", "взлом", "корпорация"],
    neighbors: [{ id: "cyberpunk_neon_synth", weight: 0.22 }],
  },
  {
    id: "decay_forgotten_lore",
    label: "Forgotten Lore & Ruins",
    category: "narrative",
    enTerms: ["lore", "forgotten", "curse", "myth", "tablet", "relics", "catacomb"],
    ruTerms: ["предания", "проклятие", "забытый", "катакомбы", "древний мир"],
    neighbors: [{ id: "dark_gothic_subterranean", weight: 0.2 }],
  },
  {
    id: "identity_clone_lineage",
    label: "Lineage, Inheritance & Identity",
    category: "narrative",
    enTerms: ["clone", "lineage", "origin", "inheritance", "hierarchical", "split"],
    ruTerms: ["клон", "происхождение", "наследие", "двойник", "родословная"],
  },
  {
    id: "machine_consciousness",
    label: "Machine Consciousness & Automata",
    category: "narrative",
    enTerms: ["android", "robot", "consciousness", "synthetic", "cybernetic", "ai-mind"],
    ruTerms: ["робот", "андроид", "сознание", "синтетик", "кибернетика"],
  },
  {
    id: "isolation_deep_expedition",
    label: "Deep Expedition & Isolation",
    category: "narrative",
    enTerms: ["expedition", "dive", "descent", "isolation", "signal", "bunker", "depths"],
    ruTerms: ["экспедиция", "погружение", "спуск", "изоляция", "бункер", "глубина"],
    neighbors: [{ id: "dark_gothic_subterranean", weight: 0.18 }],
  },
  {
    id: "rebellion_revolution",
    label: "Rebellion & Faction Conflict",
    category: "narrative",
    enTerms: ["resistance", "faction", "uprising", "freedom", "insurgent"],
    ruTerms: ["восстание", "сопротивление", "фракция", "мятеж"],
  },
  {
    id: "ecology_climate_terra",
    label: "Ecology & Living Biomes",
    category: "narrative",
    enTerms: ["ecology", "ecosystem", "biome", "terraform", "symbiosis"],
    ruTerms: ["экология", "биом", "экосистема", "симбиоз"],
    neighbors: [{ id: "nature_botanical", weight: 0.22 }],
  },
  {
    id: "time_capsule_archive",
    label: "Chronicle & Archive",
    category: "narrative",
    enTerms: ["archive", "preserved", "chronicle", "artifact", "vault"],
    ruTerms: ["архив", "хроника", "артефакт", "хранилище"],
  },
  {
    id: "alchemy_transmutation",
    label: "Alchemy & Transmutation",
    category: "narrative",
    enTerms: ["alchemy", "potion", "transmutation", "reagent", "elixir"],
    ruTerms: ["алхимия", "зелье", "трансмутация", "эликсир"],
  },
  {
    id: "clockwork_automata",
    label: "Clockwork & Brasscraft",
    category: "narrative",
    enTerms: ["clockwork", "automaton", "brass", "pendulum", "escapement"],
    ruTerms: ["часовой", "автоматоны", "латунь", "маятник"],
    neighbors: [{ id: "industrial_mechanical", weight: 0.2 }],
  },

  // --------------------------------------------------------------------------
  // 7. Engine, Tech & Open-Source Ecosystem (14 axes: 82..95)
  // --------------------------------------------------------------------------
  {
    id: "modding_ai_agent_opensource",
    label: "Open-Source, Modding & AI Hooks",
    category: "tech",
    enTerms: [
      "mod",
      "modding",
      "fork",
      "open-source",
      "opensource",
      "agent",
      "hooks",
      "sdk",
      "plugin",
      "total-conversion",
      "source-available",
    ],
    ruTerms: [
      "мод",
      "моддинг",
      "модификация",
      "форк",
      "открытый",
      "исходники",
      "исходный код",
      "агент",
      "плагин",
      "конверсия",
    ],
    neighbors: [{ id: "custom_engine_scratch", weight: 0.16 }],
  },
  {
    id: "rust_wgpu_systems",
    label: "Rust & wgpu Systems",
    category: "tech",
    enTerms: ["rust", "wgpu", "ecs", "bevy", "cargo", "crates", "rustlang"],
    ruTerms: ["раст", "руст"],
    neighbors: [
      { id: "voxel_raymarch_shader", weight: 0.22 },
      { id: "custom_engine_scratch", weight: 0.18 },
    ],
  },
  {
    id: "cpp_sdl_native",
    label: "C++ & SDL2 Native",
    category: "tech",
    enTerms: ["c++", "cpp", "sdl", "sdl2", "cmake", "native", "opengl", "vulkan", "ctest"],
    ruTerms: ["нативный", "си++"],
    neighbors: [{ id: "custom_engine_scratch", weight: 0.16 }],
  },
  {
    id: "godot_gdscript",
    label: "Godot & GDScript",
    category: "tech",
    enTerms: ["godot", "gdscript", "godot4", "scene-tree"],
    ruTerms: ["годо", "годот"],
  },
  {
    id: "typescript_web_canvas",
    label: "TypeScript & WebGL/Canvas",
    category: "tech",
    enTerms: [
      "typescript",
      "javascript",
      "phaser",
      "threejs",
      "three.js",
      "webgl",
      "webgpu",
      "glsl",
      "pixi",
      "canvas",
    ],
    ruTerms: ["тайпскрипт", "канвас", "вебгл", "вебгпу"],
    neighbors: [{ id: "crossplay_web_wasm", weight: 0.2 }],
  },
  {
    id: "python_pygame",
    label: "Python & Pygame",
    category: "tech",
    enTerms: ["python", "pygame", "pytest", "arcade-py"],
    ruTerms: ["питон", "пайгейм"],
  },
  {
    id: "unity_csharp",
    label: "Unity & C#",
    category: "tech",
    enTerms: ["unity", "csharp", "c#", "dotnet", "shadergraph"],
    ruTerms: ["юнити", "си шарп"],
  },
  {
    id: "unreal_blueprint",
    label: "Unreal Engine",
    category: "tech",
    enTerms: ["unreal", "ue5", "ue4", "blueprint", "lumen", "nanite"],
    ruTerms: ["анрил", "анриал"],
  },
  {
    id: "custom_engine_scratch",
    label: "Custom Engine & Architecture",
    category: "tech",
    enTerms: ["custom-engine", "from-scratch", "engine", "renderer", "framework", "pipeline"],
    ruTerms: ["движок", "собственный движок", "с нуля", "архитектура", "рендерер"],
    neighbors: [{ id: "modding_ai_agent_opensource", weight: 0.15 }],
  },
  {
    id: "ecs_data_oriented",
    label: "ECS & Data-Oriented Design",
    category: "tech",
    enTerms: ["ecs", "entity-component", "data-oriented", "deterministic", "simulation-step"],
    ruTerms: ["детерминированный", "сущности", "компоненты"],
    neighbors: [{ id: "rust_wgpu_systems", weight: 0.18 }],
  },
  {
    id: "netcode_deterministic",
    label: "Rollback & Deterministic Netcode",
    category: "tech",
    enTerms: ["rollback", "lockstep", "snapshot", "interpolation", "netcode", "udp"],
    ruTerms: ["неткод", "синхронизация", "откат", "сетевой код"],
    neighbors: [{ id: "coop_multiplayer_rollback", weight: 0.28 }],
  },
  {
    id: "shader_compute_gpu",
    label: "GPU Shaders & Post-Processing",
    category: "tech",
    enTerms: ["glsl", "wgsl", "hlsl", "compute", "post-processing", "shader", "shaders"],
    ruTerms: ["шейдер", "шейдеры", "постпроцессинг", "графический конвейер"],
    neighbors: [{ id: "voxel_raymarch_shader", weight: 0.24 }],
  },
  {
    id: "audio_synth_dsp",
    label: "DSP Audio & Synthesizers",
    category: "tech",
    enTerms: ["dsp", "synthesizer", "fmod", "procedural-audio", "tracker", "ost"],
    ruTerms: ["синтезатор", "саундтрек", "звуковой движок"],
    neighbors: [{ id: "rhythm_music", weight: 0.22 }],
  },
  {
    id: "cli_tui_tooling",
    label: "SDK, CLI & Dev Tooling",
    category: "tech",
    enTerms: ["cli", "sdk", "tooling", "compiler", "devtools"],
    ruTerms: ["инструменты", "компилятор", "сдк"],
  },
];

export const CONCEPT_AXES: readonly ConceptAxis[] = RAW_CONCEPT_DEFS.map((def, index) => ({
  ...def,
  index,
}));

const CONCEPT_BY_ID = new Map<string, ConceptAxis>(CONCEPT_AXES.map((axis) => [axis.id, axis]));

const CYRILLIC_SHORT_I_PLACEHOLDER = "\uE001";

/**
 * Normalizes text, converts Cyrillic ё -> е while preserving й,
 * strips combining diacritics (NFKD), lowercases, and normalizes punctuation
 * for both TypeScript matching and PostgreSQL `to_tsvector` indexing.
 */
export function normalizeAndUnaccentText(text: string): string {
  if (!text) return "";
  const preserved = text
    .replace(/ё/g, "е")
    .replace(/Ё/g, "Е")
    .replace(/й/g, CYRILLIC_SHORT_I_PLACEHOLDER)
    .replace(/Й/g, CYRILLIC_SHORT_I_PLACEHOLDER);

  const stripped = preserved
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(new RegExp(CYRILLIC_SHORT_I_PLACEHOLDER, "g"), "й")
    .toLowerCase();

  return stripped
    .replace(/[/_|]+/g, " ")
    .replace(/[^\p{L}\p{N}\s+#-]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokenizeWords(normalizedText: string): string[] {
  if (!normalizedText) return [];
  return normalizedText
    .split(/[\s-]+/)
    .map((w) => w.trim())
    .filter((w) => w.length >= 2);
}

function stemToken(token: string): string {
  // Lightweight bilingual EN/RU morphological stemmer for concept matching
  if (/^[a-z0-9+#]+$/.test(token)) {
    if (token.length > 5 && token.endsWith("ing")) return token.slice(0, -3);
    if (token.length > 4 && token.endsWith("ed")) return token.slice(0, -2);
    if (token.length > 4 && token.endsWith("es")) return token.slice(0, -2);
    if (token.length > 4 && token.endsWith("s") && !token.endsWith("ss")) return token.slice(0, -1);
    return token;
  }

  // Russian suffix trimming (adjectives, nouns, participles)
  const ruSuffixes = [
    "иями",
    "ями",
    "ами",
    "ого",
    "его",
    "ому",
    "ему",
    "ыми",
    "ими",
    "иях",
    "ах",
    "ях",
    "ов",
    "ев",
    "ей",
    "ой",
    "ий",
    "ый",
    "ая",
    "яя",
    "ое",
    "ее",
    "ые",
    "ие",
    "ом",
    "ем",
    "ам",
    "ям",
    "ую",
    "юю",
    "ть",
    "ся",
    "у",
    "ю",
    "а",
    "я",
    "е",
    "и",
    "о",
    "ы",
  ];
  for (const suffix of ruSuffixes) {
    if (token.length - suffix.length >= 4 && token.endsWith(suffix)) {
      return token.slice(0, -suffix.length);
    }
  }
  return token;
}

function sharedPrefixLen(a: string, b: string): number {
  const max = Math.min(a.length, b.length);
  let i = 0;
  while (i < max && a[i] === b[i]) {
    i += 1;
  }
  return i;
}

function fnv1a32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function murmurMix32(input: string): number {
  let h = 0x9e3779b9;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x85ebca6b);
    h ^= h >>> 13;
  }
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

export function l2Normalize(vec: number[]): number[] {
  let normSq = 0;
  for (let i = 0; i < vec.length; i += 1) {
    const v = vec[i] ?? 0;
    normSq += v * v;
  }
  if (normSq <= 1e-12) {
    return vec.map(() => 0);
  }
  const invNorm = 1 / Math.sqrt(normSq);
  return vec.map((v) => Number((v * invNorm).toFixed(6)));
}

export interface ProjectEmbeddingInput {
  title?: string;
  description?: string;
  engine?: string;
  language?: string;
  genre?: string | null;
  architectureNotes?: string;
  moddingHooks?: readonly string[];
  extraText?: string;
}

export interface LocalEmbeddingResult {
  vector: number[];
  facets: Record<string, number>;
  topConcepts: string[];
  searchText: string;
  model: string;
  dim: number;
}

function buildInputSearchText(input: ProjectEmbeddingInput | string): string {
  if (typeof input === "string") {
    return normalizeAndUnaccentText(input);
  }
  const parts = [
    input.title ?? "",
    input.genre ?? "",
    input.engine ?? "",
    input.language ?? "",
    input.description ?? "",
    input.architectureNotes ?? "",
    ...(input.moddingHooks ?? []),
    input.extraText ?? "",
  ];
  return normalizeAndUnaccentText(parts.filter(Boolean).join(" "));
}

function activateConceptAxes(normalizedText: string): Float64Array {
  const scores = new Float64Array(CONCEPT_AXES_DIM);
  if (!normalizedText) return scores;

  const words = tokenizeWords(normalizedText);
  const stemmedWords = words.map(stemToken);

  for (const axis of CONCEPT_AXES) {
    let rawActivation = 0;
    const allTerms = [...axis.enTerms, ...axis.ruTerms];

    for (const rawTerm of allTerms) {
      const term = normalizeAndUnaccentText(rawTerm);
      if (!term) continue;

      if (term.includes(" ") || term.includes("-")) {
        const phraseSpace = term.replace(/-/g, " ");
        if (normalizedText.includes(phraseSpace) || normalizedText.includes(term)) {
          rawActivation += 1.35;
          continue;
        }
      }

      const termStem = stemToken(term);
      let termScore = 0;
      for (let i = 0; i < words.length; i += 1) {
        const w = words[i]!;
        const ws = stemmedWords[i]!;
        if (w === term || ws === termStem) {
          termScore = Math.max(termScore, 1.0);
        } else if (
          termStem.length >= 5 &&
          ws.length >= 5 &&
          sharedPrefixLen(ws, termStem) >= Math.min(ws.length, termStem.length, 6) &&
          Math.abs(ws.length - termStem.length) <= 3
        ) {
          termScore = Math.max(termScore, 0.72);
        }
      }
      rawActivation += termScore;
    }

    if (rawActivation > 0) {
      // Saturating activation so repeated mentions help without blowing up one axis
      scores[axis.index] = Math.min(2.2, Math.log1p(rawActivation) * 1.15);
    }
  }

  // Concept-graph neighbor spreading (1-hop semantic priming)
  const spread = new Float64Array(scores);
  for (const axis of CONCEPT_AXES) {
    const base = scores[axis.index] ?? 0;
    if (base <= 0 || !axis.neighbors) continue;
    for (const neighbor of axis.neighbors) {
      const target = CONCEPT_BY_ID.get(neighbor.id);
      if (!target) continue;
      spread[target.index] = (spread[target.index] ?? 0) + base * neighbor.weight;
    }
  }

  return spread;
}

function addLexicalHashFeatures(normalizedText: string, vec: number[]): void {
  const words = tokenizeWords(normalizedText);
  const addFeature = (token: string, weight: number) => {
    const bucket = fnv1a32(token) % LEXICAL_HASH_DIM;
    const sign = (murmurMix32(token) & 1) === 0 ? 1 : -1;
    const idx = CONCEPT_AXES_DIM + bucket;
    vec[idx] = (vec[idx] ?? 0) + sign * weight;
  };

  for (let i = 0; i < words.length; i += 1) {
    const w = words[i]!;
    const stemmed = stemToken(w);
    addFeature(`w:${w}`, 1.0);
    if (stemmed !== w) {
      addFeature(`s:${stemmed}`, 0.85);
    }

    if (i + 1 < words.length) {
      addFeature(`b:${w}_${words[i + 1]!}`, 0.75);
    }

    if (w.length >= 3 && w.length <= 24) {
      for (let c = 0; c <= w.length - 3; c += 1) {
        addFeature(`c3:${w.slice(c, c + 3)}`, 0.28);
      }
    }
    if (w.length >= 4 && w.length <= 24) {
      for (let c = 0; c <= w.length - 4; c += 1) {
        addFeature(`c4:${w.slice(c, c + 4)}`, 0.34);
      }
    }
  }
}

/**
 * Computes a deterministic 256-dim L2-normalized bilingual (EN + RU) embedding:
 * - Dims 0..95: 96 curated abstract game concepts with graph neighbor spreading
 * - Dims 96..255: signed double-hash feature projection over words, bigrams, and char 3/4-grams
 */
export function computeLocalEmbedding(input: ProjectEmbeddingInput | string): LocalEmbeddingResult {
  const searchText = buildInputSearchText(input);
  const conceptScores = activateConceptAxes(searchText);

  const rawVec = new Array<number>(EMBEDDING_DIM).fill(0);

  // Boost concept subspace slightly relative to raw hash subspace so abstract mood/genre intent carries strong signal
  const conceptEntries: Array<{ id: string; score: number }> = [];
  for (const axis of CONCEPT_AXES) {
    const score = conceptScores[axis.index] ?? 0;
    if (score > 0.05) {
      rawVec[axis.index] = score * 1.6;
      conceptEntries.push({ id: axis.id, score: Number(score.toFixed(4)) });
    }
  }

  addLexicalHashFeatures(searchText, rawVec);

  // Rebalance lexical subspace L2 norm to ~0.75 of concept subspace norm when concepts are active
  let conceptNormSq = 0;
  for (let i = 0; i < CONCEPT_AXES_DIM; i += 1) {
    conceptNormSq += (rawVec[i] ?? 0) * (rawVec[i] ?? 0);
  }
  let lexicalNormSq = 0;
  for (let i = CONCEPT_AXES_DIM; i < EMBEDDING_DIM; i += 1) {
    lexicalNormSq += (rawVec[i] ?? 0) * (rawVec[i] ?? 0);
  }

  if (conceptNormSq > 0 && lexicalNormSq > 0) {
    const targetLexicalNorm = Math.sqrt(conceptNormSq) * 0.72;
    const scale = targetLexicalNorm / Math.sqrt(lexicalNormSq);
    for (let i = CONCEPT_AXES_DIM; i < EMBEDDING_DIM; i += 1) {
      rawVec[i] = (rawVec[i] ?? 0) * scale;
    }
  }

  const vector = l2Normalize(rawVec);

  conceptEntries.sort((a, b) => b.score - a.score);
  const facets: Record<string, number> = {};
  for (const entry of conceptEntries.slice(0, 16)) {
    facets[entry.id] = entry.score;
  }

  return {
    vector,
    facets,
    topConcepts: conceptEntries.slice(0, 6).map((e) => e.id),
    searchText,
    model: LOCAL_EMBEDDING_MODEL,
    dim: EMBEDDING_DIM,
  };
}

export interface ExpandedAbstractQuery {
  rawQuery: string;
  normalizedQuery: string;
  matchedConcepts: Array<{ id: string; label: string; score: number }>;
  expandedEnTerms: string[];
  expandedRuTerms: string[];
  expandedTerms: string[];
  tsQueryTerms: string[];
  anchorHint: string | null;
}

function extractAnchorHint(normalizedQuery: string): string | null {
  const patterns = [
    /(?:something\s+like|similar\s+to|games?\s+like|like)\s+([a-z0-9][a-z0-9\s-]{1,48})$/i,
    /(?:похож[иеаяй]*\s+на|вроде|как|типа)\s+([\p{L}0-9][\p{L}0-9\s-]{1,48})$/iu,
  ];
  for (const pattern of patterns) {
    const match = normalizedQuery.match(pattern);
    if (match?.[1]) {
      return match[1].trim();
    }
  }
  return null;
}

/**
 * HyDE-style abstract-to-concrete bilingual query expansion.
 * Translates high-level EN or RU mood/concept queries into matched concept axes,
 * bilingual search synonyms, PostgreSQL tsquery terms, and optional anchor hints.
 */
export function expandAbstractQuery(query: string): ExpandedAbstractQuery {
  const normalizedQuery = normalizeAndUnaccentText(query);
  const conceptScores = activateConceptAxes(normalizedQuery);

  const matched: Array<{ id: string; label: string; score: number; axis: ConceptAxis }> = [];
  for (const axis of CONCEPT_AXES) {
    const score = conceptScores[axis.index] ?? 0;
    if (score >= 0.28) {
      matched.push({ id: axis.id, label: axis.label, score: Number(score.toFixed(4)), axis });
    }
  }
  matched.sort((a, b) => b.score - a.score);
  const topMatched = matched.slice(0, 6);

  const enSet = new Set<string>();
  const ruSet = new Set<string>();
  for (const m of topMatched) {
    for (const t of m.axis.enTerms.slice(0, 5)) {
      enSet.add(normalizeAndUnaccentText(t));
    }
    for (const t of m.axis.ruTerms.slice(0, 4)) {
      ruSet.add(normalizeAndUnaccentText(t));
    }
  }

  const queryWords = tokenizeWords(normalizedQuery);
  const tsSet = new Set<string>(queryWords);
  for (const term of [...enSet, ...ruSet]) {
    for (const part of tokenizeWords(term)) {
      tsSet.add(part);
    }
  }

  const expandedEnTerms = [...enSet].filter(Boolean);
  const expandedRuTerms = [...ruSet].filter(Boolean);
  const expandedTerms = [...new Set([...expandedEnTerms, ...expandedRuTerms])].slice(0, 24);

  return {
    rawQuery: query,
    normalizedQuery,
    matchedConcepts: topMatched.map(({ id, label, score }) => ({ id, label, score })),
    expandedEnTerms,
    expandedRuTerms,
    expandedTerms,
    tsQueryTerms: [...tsSet].slice(0, 32),
    anchorHint: extractAnchorHint(normalizedQuery),
  };
}

/**
 * Computes cosine similarity between two vectors.
 * Returns a value in [-1, 1] (or 0 if lengths mismatch / zero norm).
 */
export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const va = a[i] ?? 0;
    const vb = b[i] ?? 0;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  if (normA <= 1e-12 || normB <= 1e-12) return 0;
  const sim = dot / (Math.sqrt(normA) * Math.sqrt(normB));
  return Math.max(-1, Math.min(1, Number(sim.toFixed(6))));
}

/**
 * Weighted Jaccard overlap between two concept facet maps.
 */
export function computeConceptOverlap(
  facetsA: Record<string, number>,
  facetsB: Record<string, number>,
): { overlapScore: number; matchedConcepts: string[] } {
  const keys = new Set([...Object.keys(facetsA), ...Object.keys(facetsB)]);
  if (keys.size === 0) return { overlapScore: 0, matchedConcepts: [] };

  let minSum = 0;
  let maxSum = 0;
  const matched: Array<{ id: string; minVal: number }> = [];

  for (const key of keys) {
    const va = Math.max(0, facetsA[key] ?? 0);
    const vb = Math.max(0, facetsB[key] ?? 0);
    const minVal = Math.min(va, vb);
    const maxVal = Math.max(va, vb);
    minSum += minVal;
    maxSum += maxVal;
    if (minVal > 0.05) {
      matched.push({ id: key, minVal });
    }
  }

  matched.sort((a, b) => b.minVal - a.minVal);
  const overlapScore = maxSum > 1e-9 ? Number((minSum / maxSum).toFixed(6)) : 0;
  return {
    overlapScore,
    matchedConcepts: matched.map((m) => m.id),
  };
}

export function getConceptLabel(conceptId: string): string {
  return CONCEPT_BY_ID.get(conceptId)?.label ?? conceptId.replaceAll("_", " ");
}

export interface SearchCandidateInput<T = unknown> {
  id: string;
  vector: readonly number[];
  facets: Record<string, number>;
  denseScore: number;
  lexicalScore: number;
  conceptScore: number;
  qualityPrior?: number; // [0..1]
  payload: T;
}

export interface CalibratedSearchCandidate<T = unknown> {
  id: string;
  vector: readonly number[];
  similarityScore: number;
  rrfScore: number;
  signals: {
    dense: number;
    lexical: number;
    concepts: number;
    rrf: number;
  };
  matchedConcepts: string[];
  payload: T;
}

/**
 * Stage-2 hybrid RRF fusion + calibrated scoring + Maximal Marginal Relevance (MMR) reranker
 * for abstract similarity search results.
 */
export function rerankSearchResultsMMR<T>(params: {
  candidates: readonly SearchCandidateInput<T>[];
  queryFacets: Record<string, number>;
  limit: number;
  lambda?: number; // 0..1 relevance vs diversity tradeoff (default 0.82)
}): CalibratedSearchCandidate<T>[] {
  const { candidates, queryFacets, limit } = params;
  const lambda = Math.max(0.2, Math.min(1, params.lambda ?? 0.82));
  if (candidates.length === 0 || limit <= 0) return [];

  const k = 60;
  const buildSearchRankMap = (
    getter: (c: SearchCandidateInput<T>) => number,
  ): Map<string, number> => {
    const sorted = [...candidates].sort((a, b) => getter(b) - getter(a));
    const ranks = new Map<string, number>();
    sorted.forEach((c, idx) => {
      ranks.set(c.id, getter(c) > 0 ? idx + 1 : sorted.length);
    });
    return ranks;
  };

  const denseRank = buildSearchRankMap((c) => c.denseScore);
  const lexicalRank = buildSearchRankMap((c) => c.lexicalScore);
  const conceptRank = buildSearchRankMap((c) => c.conceptScore);

  const maxRrfPossible = 1.4 / (k + 1) + 1.0 / (k + 1) + 1.1 / (k + 1);

  const scored: CalibratedSearchCandidate<T>[] = candidates.map((c) => {
    const rDense = denseRank.get(c.id) ?? candidates.length;
    const rLex = lexicalRank.get(c.id) ?? candidates.length;
    const rCon = conceptRank.get(c.id) ?? candidates.length;

    const rrf = 1.4 / (k + rDense) + 1.0 / (k + rLex) + 1.1 / (k + rCon);
    const rrfNorm = Math.min(1, rrf / maxRrfPossible);

    const denseClamped = Math.max(0, Math.min(1, c.denseScore));
    const lexicalClamped = Math.max(0, Math.min(1, c.lexicalScore));
    const conceptClamped = Math.max(0, Math.min(1, c.conceptScore));
    const quality = Math.max(0, Math.min(1, c.qualityPrior ?? 0.5));

    const { matchedConcepts } = computeConceptOverlap(queryFacets, c.facets);

    // Pairwise calibrated score in [0..1]
    const calibrated = Math.max(
      0,
      Math.min(
        1,
        0.46 * denseClamped +
          0.22 * conceptClamped +
          0.18 * lexicalClamped +
          0.1 * rrfNorm +
          0.04 * quality,
      ),
    );

    return {
      id: c.id,
      vector: c.vector,
      similarityScore: Number(calibrated.toFixed(4)),
      rrfScore: Number(rrf.toFixed(6)),
      signals: {
        dense: Number(denseClamped.toFixed(4)),
        lexical: Number(lexicalClamped.toFixed(4)),
        concepts: Number(conceptClamped.toFixed(4)),
        rrf: Number(rrfNorm.toFixed(4)),
      },
      matchedConcepts,
      payload: c.payload,
    };
  });

  // Sort initially by calibrated similarityScore descending
  const remaining = [...scored].sort((a, b) => b.similarityScore - a.similarityScore);
  const selected: CalibratedSearchCandidate<T>[] = [];
  const targetCount = Math.min(limit, remaining.length);

  while (selected.length < targetCount && remaining.length > 0) {
    let bestIdx = 0;
    let bestMmr = -Infinity;

    for (let i = 0; i < remaining.length; i += 1) {
      const cand = remaining[i]!;
      let maxRedundancy = 0;
      for (const picked of selected) {
        const sim = Math.max(0, cosineSimilarity(cand.vector, picked.vector));
        if (sim > maxRedundancy) maxRedundancy = sim;
      }

      const mmr = lambda * cand.similarityScore - (1 - lambda) * maxRedundancy;
      if (mmr > bestMmr) {
        bestMmr = mmr;
        bestIdx = i;
      }
    }

    const [chosen] = remaining.splice(bestIdx, 1);
    if (chosen) selected.push(chosen);
  }

  return selected;
}
