import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

const {
  cosineSimilarity,
  deterministicTestEmbed,
  POLICY_SIMILARITY_THRESHOLD,
} = await import("../src/embeddings.ts");
const { STANDARD_COMPANY_POLICIES, STRICT_COMPANY_POLICIES, PRODUCT_CATALOG_SEED } =
  await import("../src/policies-data.ts");

function loadEnvVar(name) {
  if (process.env[name]) return process.env[name];
  const devVarsPath = path.join(rootDir, ".dev.vars");
  if (fs.existsSync(devVarsPath)) {
    const content = fs.readFileSync(devVarsPath, "utf8");
    for (const line of content.split(/\r?\n/)) {
      const match = new RegExp(`^${name}=(.+)$`).exec(line.trim());
      if (match) return match[1].trim().replace(/^["']|["']$/g, "");
    }
  }
  return null;
}

async function createEmbedder() {
  const apiToken = loadEnvVar("WORKERS_AI_API_TOKEN");
  const accountId = loadEnvVar("CLOUDFLARE_ACCOUNT_ID");
  const forceTest = loadEnvVar("USE_TEST_EMBEDDER") === "1";

  if (!forceTest && apiToken && accountId) {
    console.log("Using live Workers AI @cf/baai/bge-m3 embeddings");
    const cache = new Map();
    return async (texts) => {
      const missing = texts.filter((t) => !cache.has(t));
      if (missing.length > 0) {
        const res = await fetch(
          `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/@cf/baai/bge-m3`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${apiToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ text: missing }),
          }
        );
        const json = await res.json();
        if (!res.ok || !json?.result?.data) {
          throw new Error(`Cloudflare AI error: ${JSON.stringify(json)}`);
        }
        missing.forEach((txt, i) => cache.set(txt, json.result.data[i]));
      }
      return texts.map((t) => cache.get(t));
    };
  }

  console.log("Using deterministic test embedder (USE_TEST_EMBEDDER=1 / offline CI mode)");
  return async (texts) => texts.map((t) => deterministicTestEmbed(t));
}

async function runPolicySearch(embedBatch, policies, query, threshold) {
  const allRules = [];
  for (const doc of policies) {
    doc.rules.forEach((rule, idx) => {
      allRules.push({ documentId: doc.documentId, lineNo: idx + 1, content: rule });
    });
  }
  const vecs = await embedBatch([query, ...allRules.map((r) => r.content)]);
  const qVec = vecs[0];
  const scored = allRules.map((r, idx) => ({
    ...r,
    similarity: cosineSimilarity(qVec, vecs[idx + 1]),
  }));
  scored.sort((a, b) => b.similarity - a.similarity);
  const top3 = scored.slice(0, 3);
  const topSim = top3[0]?.similarity ?? 0;
  if (topSim < threshold) {
    return { abstained: true, topSimilarity: topSim, passages: [] };
  }
  return {
    abstained: false,
    topSimilarity: topSim,
    passages: top3.filter((p) => p.similarity >= threshold),
  };
}

async function runProductSearch(embedBatch, query) {
  const vecs = await embedBatch([
    query,
    ...PRODUCT_CATALOG_SEED.map((p) => `${p.name}: ${p.description}`),
  ]);
  const qVec = vecs[0];
  const lower = query.toLowerCase();
  const scored = PRODUCT_CATALOG_SEED.map((p, idx) => {
    const exactMatch =
      p.productId.toLowerCase() === lower || p.name.toLowerCase().includes(lower);
    const sim = exactMatch ? 0.99 : cosineSimilarity(qVec, vecs[idx + 1]);
    return { productId: p.productId, similarity: sim };
  });
  scored.sort((a, b) => b.similarity - a.similarity);
  return scored.slice(0, 3);
}

async function main() {
  const evalFile = JSON.parse(
    fs.readFileSync(path.join(rootDir, "evals", "retrieval.json"), "utf8")
  );
  const threshold = evalFile.threshold ?? POLICY_SIMILARITY_THRESHOLD;
  const embedBatch = await createEmbedder();

  let answerableTotal = 0;
  let foundInTop3 = 0;
  let abstainTotal = 0;
  let correctAbstains = 0;

  for (const q of evalFile.questions) {
    const policies =
      q.company === "standard" ? STANDARD_COMPANY_POLICIES : STRICT_COMPANY_POLICIES;
    const res = await runPolicySearch(embedBatch, policies, q.query, threshold);

    if (q.expected.abstain) {
      abstainTotal++;
      if (res.abstained) {
        correctAbstains++;
        console.log(`PASS [${q.id}] Abstained as expected (topSim=${res.topSimilarity.toFixed(3)})`);
      } else {
        console.error(
          `FAIL [${q.id}] Expected ABSTAIN, got ${res.passages[0].documentId}:${res.passages[0].lineNo} (sim=${res.topSimilarity.toFixed(3)})`
        );
      }
    } else {
      answerableTotal++;
      const hit =
        !res.abstained &&
        res.passages.some(
          (p) =>
            p.documentId === q.expected.documentId && p.lineNo === q.expected.lineNo
        );
      if (hit) {
        foundInTop3++;
        console.log(
          `PASS [${q.id}] Found ${q.expected.documentId}:${q.expected.lineNo} (topSim=${res.topSimilarity.toFixed(3)})`
        );
      } else {
        console.error(
          `FAIL [${q.id}] Missed ${q.expected.documentId}:${q.expected.lineNo} (abstained=${res.abstained}, topSim=${res.topSimilarity.toFixed(3)})`
        );
      }
    }
  }

  let productTotal = 0;
  let productHits = 0;
  for (const pq of evalFile.productQuestions) {
    productTotal++;
    const top = await runProductSearch(embedBatch, pq.query);
    if (top[0]?.productId === pq.expectedProductId) {
      productHits++;
      console.log(`PASS [${pq.id}] Matched ${pq.expectedProductId} (sim=${top[0].similarity.toFixed(3)})`);
    } else {
      console.error(`FAIL [${pq.id}] Expected ${pq.expectedProductId}, got ${top[0]?.productId}`);
    }
  }

  console.log("\n=== Retrieval Evaluation Summary ===");
  console.log(`Threshold:            ${threshold}`);
  console.log(`Found in top 3:       ${foundInTop3}/${answerableTotal}`);
  console.log(`Correct abstentions:  ${correctAbstains}/${abstainTotal}`);
  console.log(`Product hybrid hits:  ${productHits}/${productTotal}`);

  if (
    foundInTop3 < answerableTotal ||
    correctAbstains < abstainTotal ||
    productHits < productTotal
  ) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("Eval failed:", err);
  process.exit(1);
});
