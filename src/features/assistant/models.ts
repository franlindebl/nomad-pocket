// Curated downloadable GGUF models for the local assistant (llama.rn).
// URLs are pinned to a Hugging Face commit so the size below stays exact
// (HEAD-checked 2026-10-24: x-linked-size == content-length == sizeBytes), and sha256 is the file's LFS
// hash (x-linked-etag), so the download manager checks both before the model is loaded.
// No `@/` imports: unit tests load this file directly.

export type GgufModel = {
  id: string;
  name: string;
  family: 'qwen' | 'gemma' | 'lfm3';
  /** Parameter count label, e.g. "0.8B". */
  params: string;
  quant: string;
  url: string;
  filename: string;
  sizeBytes: number;
  /** SHA-256 of the file (Hugging Face's LFS oid at the pinned commit). */
  sha256: string;
  /** Device RAM below which the model is not offered as a fit. */
  minRamGB: number;
  /** Context window used at load time (tokens). */
  contextTokens: number;
  /**
   * Decides by itself when to search the library (tool calling, see engine.ts):
   * `thinking` the model chooses tools with reasoning enabled (Qwen3.5, LFM3), `direct`
   * without (Gemma 4, which reasons ~350 tokens when allowed), null never.
   */
  tools: 'thinking' | 'direct' | null;
  license: string;
  licenseUrl: string;
  /** Strengths blurb key in the `assistant` namespace (`models.blurb.<id>`). */
  blurbKey: string;
  /** Rough answer quality, higher is better: decides which model becomes the default (`modelRank`). */
  rank: number;
};

export const SYSTEM_MODEL_ID = 'system';

export const GGUF_MODELS: GgufModel[] = [
  {
    id: 'qwen3.5-0.8b-q4km',
    name: 'Qwen3.5 0.8B',
    family: 'qwen',
    params: '0.8B',
    quant: 'Q4_K_M',
    url: 'https://huggingface.co/unsloth/Qwen3.5-0.8B-GGUF/resolve/6ab461498e2023f6e3c1baea90a8f0fe38ab64d0/Qwen3.5-0.8B-Q4_K_M.gguf',
    filename: 'Qwen3.5-0.8B-Q4_K_M.gguf',
    sizeBytes: 532_517_120,
    sha256: 'bd258782e35f7f458f8aced1adc053e6e92e89bc735ba3be89d38a06121dc517',
    minRamGB: 3,
    contextTokens: 4096,
    tools: 'thinking',
    license: 'Apache-2.0',
    licenseUrl: 'https://huggingface.co/Qwen/Qwen3.5-0.8B',
    blurbKey: 'tiny',
    rank: 1,
  },
  {
    id: 'lfm3-1.7b-q4km',
    name: 'LFM3-1.7B',
    family: 'lfm3',
    params: '1.7B',
    quant: 'Q4_K_M',
    url: 'https://huggingface.co/LiquidAI/LFM3-1.7B-GGUF/resolve/cd0c74c575b5c416f3011b5b4c298077f26ca8c2/LFM3-1.7B-Q4_K_M.gguf',
    filename: 'LFM3-1.7B-Q4_K_M.gguf',
    sizeBytes: 1_099_627_808,
    sha256: '3793e1e6e2266919d6e015287221b41100175a98eddaba92e111aed3b05c93c4',
    minRamGB: 4,
    contextTokens: 4096,
    tools: 'thinking',
    license: 'LFM Open License v1.0',
    licenseUrl: 'https://huggingface.co/LiquidAI/LFM3-1.7B-GGUF/blob/cd0c74c575b5c416f3011b5b4c298077f26ca8c2/LICENSE',
    blurbKey: 'lfm3',
    rank: 1.75,
  },
  {
    id: 'qwen3.5-2b-q4km',
    name: 'Qwen3.5 2B',
    family: 'qwen',
    params: '2B',
    quant: 'Q4_K_M',
    url: 'https://huggingface.co/unsloth/Qwen3.5-2B-GGUF/resolve/f6d5376be1edb4d416d56da11e5397a961aca8ae/Qwen3.5-2B-Q4_K_M.gguf',
    filename: 'Qwen3.5-2B-Q4_K_M.gguf',
    sizeBytes: 1_280_835_840,
    sha256: 'aaf42c8b7c3cab2bf3d69c355048d4a0ee9973d48f16c731c0520ee914699223',
    minRamGB: 4,
    contextTokens: 4096,
    tools: 'thinking',
    license: 'Apache-2.0',
    licenseUrl: 'https://huggingface.co/Qwen/Qwen3.5-2B',
    blurbKey: 'balanced',
    rank: 2,
  },
  {
    id: 'qwen3.5-4b-q4km',
    name: 'Qwen3.5 4B',
    family: 'qwen',
    params: '4B',
    quant: 'Q4_K_M',
    url: 'https://huggingface.co/unsloth/Qwen3.5-4B-GGUF/resolve/e87f176479d0855a907a41277aca2f8ee7a09523/Qwen3.5-4B-Q4_K_M.gguf',
    filename: 'Qwen3.5-4B-Q4_K_M.gguf',
    sizeBytes: 2_740_937_888,
    sha256: '00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4',
    minRamGB: 7,
    contextTokens: 6144,
    tools: 'thinking',
    license: 'Apache-2.0',
    licenseUrl: 'https://huggingface.co/Qwen/Qwen3.5-4B',
    blurbKey: 'smart',
    rank: 4,
  },
  {
    id: 'gemma-4-e2b-q4km',
    name: 'Gemma 4 E2B',
    family: 'gemma',
    params: 'E2B',
    quant: 'Q4_K_M',
    url: 'https://huggingface.co/unsloth/gemma-4-E2B-it-GGUF/resolve/0314792d7f1f7e229411f620751375812bb9faf2/gemma-4-E2B-it-Q4_K_M.gguf',
    filename: 'gemma-4-E2B-it-Q4_K_M.gguf',
    sizeBytes: 3_106_738_272,
    sha256: '740185b21d22ceb83a11c3aa62ad5842ef32c70f6096d756bbee85a1e4ec34b8',
    minRamGB: 8,
    contextTokens: 6144,
    tools: 'direct',
    license: 'Apache-2.0',
    licenseUrl: 'https://huggingface.co/google/gemma-4-E2B-it',
    blurbKey: 'multilingual',
    rank: 3,
  },
];

export function getModel(id: string | null | undefined): GgufModel | undefined {
  return GGUF_MODELS.find((m) => m.id === id);
}

/**
 * Apple's on-device model (~3B, 2-bit) ranks below every downloadable model but Qwen3.5 0.8B: on 50
 * crisis questions over the Spain kit it scored 0.42 of 3 against Qwen3.5 4B's 1.30, said "not found"
 * to 27, and its guardrails refuse questions about fire, wounds or charging a phone
 * (docs/ASSISTANT_QUALITY_PLAN.md).
 */
const SYSTEM_MODEL_RANK = 1.5;

/** Answer quality of a model id ('system' included); 0 for nothing or an unknown id. */
export function modelRank(id: string | null | undefined): number {
  if (id === SYSTEM_MODEL_ID) return SYSTEM_MODEL_RANK;
  return getModel(id)?.rank ?? 0;
}

/** The most capable of `ids` (the first one on a tie), null when empty. */
export function bestModel(ids: string[]): string | null {
  let best: string | null = null;
  for (const id of ids) if (best == null || modelRank(id) > modelRank(best)) best = id;
  return best;
}

/** Installed-memory reading (bytes, as reported by the OS) → GB, rounded up a bit. */
export function ramGB(totalMemoryBytes: number | null | undefined): number | null {
  if (!totalMemoryBytes || totalMemoryBytes <= 0) return null;
  // Phones report slightly less than the marketed size (e.g. 7.5 GB for 8 GB).
  return Math.round((totalMemoryBytes / 1024 ** 3) * 2) / 2;
}

export type Fit = 'good' | 'tight' | 'tooBig';

/** How well a model fits a device's RAM. Unknown RAM is treated as "good". */
export function modelFit(model: GgufModel, ram: number | null): Fit {
  if (ram == null) return 'good';
  if (ram + 0.5 < model.minRamGB) return 'tooBig';
  if (ram < model.minRamGB + 0.5) return 'tight';
  return 'good';
}

/** Best model for the device: the largest that fits comfortably, preferring Qwen. */
export function recommendModel(ram: number | null): GgufModel {
  if (ram == null) return getModel('qwen3.5-2b-q4km')!;
  const fits = GGUF_MODELS.filter((m) => m.family === 'qwen' && modelFit(m, ram) === 'good');
  return fits[fits.length - 1] ?? GGUF_MODELS[0];
}
