const DEFAULT_DIMENSIONS = 256;

const STOP_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "can", "do", "does",
  "for", "from", "if", "in", "into", "is", "it", "of", "on", "or", "so",
  "that", "the", "their", "them", "they", "this", "to", "with",
]);

/**
 * Lightweight domain synonym / concept clusters used by the offline deterministic embedder
 * so paraphrased queries (e.g. "booths" -> "tables", "drop" -> "cancel", "reopen" -> "release")
 * map onto shared semantic dimensions without requiring external network calls.
 */
const CONCEPT_CLUSTERS = [
  {
    concept: "concept_party_limits",
    weight: 1.6,
    terms: ["party", "group", "guest", "guests", "diner", "diners", "people", "person", "headcount", "size", "max", "maximum", "minimum", "10", "split", "private"],
  },
  {
    concept: "concept_table_allocation",
    weight: 2.0,
    terms: ["table", "tables", "booth", "booths", "seat", "seats", "seating", "needed", "require", "required", "allocate", "allocation", "ceil", "math", "four", "4", "divide"],
  },
  {
    concept: "concept_operating_hours",
    weight: 1.6,
    terms: ["hour", "hours", "open", "close", "operating", "schedule", "time", "morning", "10:00", "22:00", "10", "22", "future", "past"],
  },
  {
    concept: "concept_slot_release",
    weight: 2.2,
    terms: ["reopen", "freed", "free", "release", "released", "pool", "capacity", "available", "availability", "remaining", "slot", "slots", "consume", "occupy", "other", "evening", "dinner"],
  },
  {
    concept: "concept_cancellation_action",
    weight: 1.4,
    terms: ["cancel", "cancelled", "cancelling", "cancellation", "drop", "call off", "calls off", "called off", "revoke", "withdraw", "abort"],
  },
  {
    concept: "concept_cancellation_cutoff",
    weight: 2.2,
    terms: ["late", "too late", "cutoff", "deadline", "window", "before", "advance", "ahead", "remaining", "2 hours", "2-hour", "two-hour", "hours", "pm", "arrival"],
  },
  {
    concept: "concept_double_cancel",
    weight: 1.8,
    terms: ["already", "twice", "again", "second", "double", "unknown", "missing", "not found", "404"],
  },
  {
    concept: "concept_attachments",
    weight: 2.0,
    terms: ["attach", "attachment", "attachments", "upload", "file", "pdf", "png", "jpeg", "dietary", "allergy", "floorplan", "mime", "magic", "oversize", "2 mib", "credentials", "phone", "staff"],
  },
];

function fnv1aHash(str, seed = 2166136261) {
  let hash = seed >>> 0;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash;
}

function stemToken(token) {
  if (token.length <= 3) return token;
  if (token.endsWith("ies") && token.length > 4) return `${token.slice(0, -3)}y`;
  if (token.endsWith("ing") && token.length > 5) return token.slice(0, -3);
  if (token.endsWith("ed") && token.length > 4) return token.slice(0, -2);
  if (token.endsWith("s") && !token.endsWith("ss")) return token.slice(0, -1);
  return token;
}

function tokenize(text) {
  const cleaned = String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9:.-]+/g, " ")
    .trim();
  if (!cleaned) return [];
  return cleaned
    .split(/\s+/)
    .filter((tok) => tok && !STOP_WORDS.has(tok));
}

function addHashedFeature(vector, feature, weight) {
  const dimensions = vector.length;
  const idx = fnv1aHash(feature, 2166136261) % dimensions;
  const sign = (fnv1aHash(feature, 374761393) & 1) === 0 ? 1 : -1;
  vector[idx] += sign * weight;
}

function normalizeVector(vector) {
  let normSq = 0;
  for (let i = 0; i < vector.length; i++) {
    normSq += vector[i] * vector[i];
  }
  if (normSq === 0) {
    return Array.from(vector);
  }
  const invNorm = 1 / Math.sqrt(normSq);
  const out = new Array(vector.length);
  for (let i = 0; i < vector.length; i++) {
    out[i] = vector[i] * invNorm;
  }
  return out;
}

/**
 * Deterministic offline dense vector embedder (word unigrams/bigrams,
 * character 3-grams, and domain concept projections) producing L2-normalized vectors.
 */
function createLocalSemanticEmbedder({ dimensions = DEFAULT_DIMENSIONS } = {}) {
  function embedSingle(text) {
    const vec = new Float64Array(dimensions);
    const lowerText = String(text || "").toLowerCase();
    const tokens = tokenize(lowerText);
    const stemmed = tokens.map(stemToken);

    for (let i = 0; i < stemmed.length; i++) {
      const tok = stemmed[i];
      addHashedFeature(vec, `w:${tok}`, 1.2);

      if (i + 1 < stemmed.length) {
        addHashedFeature(vec, `bg:${tok}_${stemmed[i + 1]}`, 0.9);
      }

      if (tok.length >= 3) {
        for (let c = 0; c <= tok.length - 3; c++) {
          addHashedFeature(vec, `c3:${tok.slice(c, c + 3)}`, 0.35);
        }
      }
    }

    const tokenSet = new Set([...tokens, ...stemmed]);
    for (const cluster of CONCEPT_CLUSTERS) {
      let hits = 0;
      for (const term of cluster.terms) {
        if (term.includes(" ")) {
          if (lowerText.includes(term)) hits += 1;
        } else if (tokenSet.has(term) || tokenSet.has(stemToken(term))) {
          hits += 1;
        }
      }
      if (hits > 0) {
        // Sublinear saturation prevents a single repeated concept from drowning out others
        const scaled = cluster.weight * (1 + Math.log1p(hits));
        addHashedFeature(vec, cluster.concept, scaled);
        addHashedFeature(vec, `${cluster.concept}_2`, scaled * 0.7);
      }
    }

    return normalizeVector(vec);
  }

  return {
    modelName: "local-semantic-hash-v1",
    dimensions,
    async embedText(text) {
      return embedSingle(text);
    },
    async embedBatch(texts) {
      return texts.map((t) => embedSingle(t));
    },
  };
}

/**
 * Production OpenAI embedding adapter (e.g. text-embedding-3-small, 1536 dims).
 */
function createOpenAIEmbedder({
  apiKey = process.env.OPENAI_API_KEY,
  model = "text-embedding-3-small",
  fetchImpl = fetch,
} = {}) {
  if (!apiKey) {
    throw new Error("OPENAI_API_KEY is required for OpenAI embedder.");
  }

  async function embedBatch(texts) {
    const response = await fetchImpl("https://api.openai.com/v1/embeddings", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ model, input: texts }),
    });
    if (!response.ok) {
      throw new Error(`OpenAI embeddings request failed with status ${response.status}`);
    }
    const payload = await response.json();
    return payload.data.map((item) => normalizeVector(item.embedding));
  }

  return {
    modelName: model,
    dimensions: model === "text-embedding-3-large" ? 3072 : 1536,
    async embedText(text) {
      const [vec] = await embedBatch([text]);
      return vec;
    },
    embedBatch,
  };
}

function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) {
    return 0;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function matchesMetadataFilter(metadata = {}, filter = {}) {
  if (!filter || typeof filter !== "object") return true;
  if (filter.category && metadata.category !== filter.category) return false;
  if (filter.sourceType && metadata.sourceType !== filter.sourceType) return false;
  if (filter.docId && metadata.docId !== filter.docId) return false;
  if (filter.endpoint && metadata.endpoint !== filter.endpoint) return false;
  if (
    filter.statusCode !== undefined &&
    (!Array.isArray(metadata.statusCodes) || !metadata.statusCodes.includes(Number(filter.statusCode)))
  ) {
    return false;
  }
  return true;
}

class InMemoryVectorStore {
  constructor() {
    this.records = [];
  }

  clear() {
    this.records = [];
  }

  upsert(items) {
    for (const item of items) {
      const existingIdx = this.records.findIndex((r) => r.chunkId === item.chunkId);
      if (existingIdx >= 0) {
        this.records[existingIdx] = item;
      } else {
        this.records.push(item);
      }
    }
  }

  search(queryVector, { topK = 3, minScore = 0, filter = {} } = {}) {
    const scored = [];
    for (const record of this.records) {
      if (!matchesMetadataFilter(record.metadata, filter)) {
        continue;
      }
      const score = cosineSimilarity(queryVector, record.vector);
      if (score >= minScore) {
        scored.push({
          chunkId: record.chunkId,
          docId: record.docId,
          title: record.title,
          sectionTitle: record.sectionTitle,
          score: Number(score.toFixed(4)),
          text: record.text,
          metadata: record.metadata,
        });
      }
    }

    scored.sort((a, b) => b.score - a.score || a.chunkId.localeCompare(b.chunkId));
    return scored.slice(0, topK);
  }
}

function createSemanticSearchService({
  chunks = [],
  embedder = createLocalSemanticEmbedder(),
  vectorStore = new InMemoryVectorStore(),
} = {}) {
  let indexed = false;

  async function ensureIndexed() {
    if (indexed) return;
    if (chunks.length > 0) {
      const vectors = await embedder.embedBatch(chunks.map((c) => c.text));
      const records = chunks.map((chunk, i) => ({
        ...chunk,
        vector: vectors[i],
      }));
      vectorStore.upsert(records);
    }
    indexed = true;
  }

  async function search(query, { topK = 3, minScore = 0, filter = {} } = {}) {
    if (typeof query !== "string" || !query.trim()) {
      const err = new Error("Search query must be a non-empty string.");
      err.statusCode = 400;
      throw err;
    }

    const boundedTopK = Number.isInteger(Number(topK)) && Number(topK) > 0
      ? Math.min(Number(topK), 20)
      : 3;

    await ensureIndexed();
    const queryVector = await embedder.embedText(query.trim());
    const results = vectorStore.search(queryVector, {
      topK: boundedTopK,
      minScore: Number(minScore) || 0,
      filter,
    });

    return {
      query: query.trim(),
      model: embedder.modelName,
      dimensions: embedder.dimensions,
      indexedChunks: vectorStore.records.length,
      filter,
      results,
    };
  }

  async function evaluate(evalQueries) {
    await ensureIndexed();
    const outcomes = [];
    for (const item of evalQueries) {
      const response = await search(item.query, { topK: 3 });
      const top1 = response.results[0] || null;
      const top3Ids = response.results.map((r) => r.chunkId);
      outcomes.push({
        id: item.id,
        query: item.query,
        expectedChunkId: item.expectedChunkId,
        actualTop1ChunkId: top1 ? top1.chunkId : null,
        actualTop1Score: top1 ? top1.score : 0,
        top1Matched: Boolean(top1 && top1.chunkId === item.expectedChunkId),
        top3Matched: top3Ids.includes(item.expectedChunkId),
        topResults: response.results.map((r) => ({ chunkId: r.chunkId, score: r.score })),
      });
    }

    const top1Passed = outcomes.filter((o) => o.top1Matched).length;
    return {
      model: embedder.modelName,
      dimensions: embedder.dimensions,
      total: outcomes.length,
      top1Passed,
      top1Accuracy: outcomes.length ? Number((top1Passed / outcomes.length).toFixed(4)) : 0,
      outcomes,
    };
  }

  return {
    embedder,
    vectorStore,
    ensureIndexed,
    search,
    evaluate,
  };
}

module.exports = {
  DEFAULT_DIMENSIONS,
  createLocalSemanticEmbedder,
  createOpenAIEmbedder,
  cosineSimilarity,
  matchesMetadataFilter,
  InMemoryVectorStore,
  createSemanticSearchService,
};
