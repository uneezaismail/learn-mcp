export const EMBEDDING_MODEL = "@cf/baai/bge-m3";
export const EMBEDDING_DIMENSIONS = 1024;
export const POLICY_SIMILARITY_THRESHOLD = 0.45;
export const PRODUCT_SIMILARITY_THRESHOLD = 0.38;

export interface EmbeddingEnv {
  AI?: Ai;
  USE_TEST_EMBEDDER?: string;
}

const CONCEPT_GROUPS: Array<{ weight: number; keywords: string[] }> = [
  { weight: 4.5, keywords: ["discount", "off", "rebate", "percent", "%", "markdown", "reduction", "introductory", "promo", "price cut"] },
  { weight: 4.5, keywords: ["new customer", "first order", "new account", "onboarding", "starter"] },
  { weight: 4.5, keywords: ["return", "returns", "returned", "refund", "refunds", "refunded", "exchange", "send back", "rma"] },
  { weight: 4.5, keywords: ["opened", "broken seal", "used"] },
  { weight: 4.5, keywords: ["unopened", "original packaging", "sealed", "unused"] },
  { weight: 4.5, keywords: ["damaged", "spoiled", "defective", "broken", "faulty"] },
  { weight: 4.5, keywords: ["credit", "payment", "terms", "net-30", "net-15", "net 30", "net 15", "cod", "cash on delivery", "pay later", "invoice"] },
  { weight: 4.5, keywords: ["bulk", "volume", "wholesale", "50 units", "large order", "tier"] },
  { weight: 4.5, keywords: ["cold", "vaccines", "vaccine", "chilled", "cool", "refrigerated", "freezer", "temperature", "cold storage", "biologics", "insulated", "cooler"] },
  { weight: 4.0, keywords: ["rice", "basmati", "grain", "staple", "biryani"] },
  { weight: 4.0, keywords: ["oil", "cooking", "fry", "ghee", "kitchen"] },
  { weight: 4.0, keywords: ["flour", "wheat", "atta", "baking", "bread", "roti"] },
  { weight: 4.0, keywords: ["tea", "green tea", "beverage", "drink", "leaf"] },
  { weight: 4.0, keywords: ["lentils", "dal", "pulses", "protein"] },
  { weight: 4.0, keywords: ["spice", "masala", "seasoning", "curry"] },
  { weight: 4.0, keywords: ["paratha", "frozen", "ready to cook", "bread"] },
];

function fnv1aHash(str: string): number {
  let hash = 2166136261;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

/**
 * Deterministic 1,024-dimension L2-normalized vector generator for unit tests and CI.
 * Needs no network or Workers AI quota while preserving synonym/meaning proximity.
 */
export function deterministicTestEmbed(text: string): number[] {
  const vec = new Float64Array(EMBEDDING_DIMENSIONS);
  const lower = text.toLowerCase();

  CONCEPT_GROUPS.forEach((group, idx) => {
    for (const kw of group.keywords) {
      const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = kw === "%" ? /%/ : new RegExp(`\\b${escaped}\\b`, "i");
      if (re.test(lower)) {
        const slotA = (idx * 7) % 128;
        const slotB = (idx * 7 + 3) % 128;
        vec[slotA] += group.weight;
        vec[slotB] += group.weight * 0.7;
      }
    }
  });

  const words = lower.replace(/[^a-z0-9%\s-]/g, " ").split(/\s+/).filter((w) => w.length >= 2);
  for (const word of words) {
    const idx = 128 + (fnv1aHash(word) % (EMBEDDING_DIMENSIONS - 128));
    vec[idx] += 1.0;

    for (let i = 0; i <= word.length - 3; i++) {
      const tri = word.slice(i, i + 3);
      const triIdx = 128 + (fnv1aHash(`tri:${tri}`) % (EMBEDDING_DIMENSIONS - 128));
      vec[triIdx] += 0.35;
    }
  }

  let normSq = 0;
  for (let i = 0; i < vec.length; i++) {
    normSq += vec[i] * vec[i];
  }
  const norm = Math.sqrt(normSq) || 1;
  const out = new Array<number>(EMBEDDING_DIMENSIONS);
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) {
    out[i] = Number((vec[i] / norm).toFixed(6));
  }
  return out;
}

/**
 * Embeds texts using Cloudflare Workers AI `@cf/baai/bge-m3` (1,024 dimensions),
 * or the deterministic test embedder when `USE_TEST_EMBEDDER=1` / no AI binding.
 * Fails loudly unless every returned vector has 1,024 numbers.
 */
export async function embedTexts(
  texts: string[],
  env?: EmbeddingEnv
): Promise<number[][]> {
  if (texts.length === 0) return [];

  const forceTest =
    env?.USE_TEST_EMBEDDER === "1" ||
    (typeof process !== "undefined" && process.env?.USE_TEST_EMBEDDER === "1");

  let vectors: number[][];

  if (forceTest || !env?.AI) {
    vectors = texts.map((t) => deterministicTestEmbed(t));
  } else {
    const result = (await env.AI.run("@cf/baai/bge-m3", {
      text: texts,
    })) as { data?: number[][] };

    if (!result || !Array.isArray(result.data)) {
      throw new Error("Workers AI bge-m3 returned an invalid embedding response.");
    }
    vectors = result.data;
  }

  if (vectors.length !== texts.length) {
    throw new Error(
      `Expected ${texts.length} embeddings from ${EMBEDDING_MODEL}, got ${vectors.length}.`
    );
  }

  for (let i = 0; i < vectors.length; i++) {
    const v = vectors[i];
    if (!Array.isArray(v) || v.length !== EMBEDDING_DIMENSIONS) {
      throw new Error(
        `Embedding vector ${i} has ${Array.isArray(v) ? v.length : "non-array"} dimensions; expected ${EMBEDDING_DIMENSIONS}.`
      );
    }
  }

  return vectors;
}

export function formatPgVector(vec: number[]): string {
  if (vec.length !== EMBEDDING_DIMENSIONS) {
    throw new Error(`Invalid vector length ${vec.length}; expected ${EMBEDDING_DIMENSIONS}.`);
  }
  return `[${vec.join(",")}]`;
}

export function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

/**
 * Splits a policy document into numbered passages (one passage per non-empty rule).
 */
export function splitPolicyIntoPassages(
  content: string
): Array<{ lineNo: number; content: string }> {
  const lines = content
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"));

  return lines.map((line, idx) => ({
    lineNo: idx + 1,
    content: line.replace(/^\d+\.\s*/, ""),
  }));
}
