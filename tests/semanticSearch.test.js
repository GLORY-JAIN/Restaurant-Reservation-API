const test = require("node:test");
const assert = require("node:assert/strict");
const {
  buildPolicyDocuments,
  chunkDocument,
  buildKnowledgeChunks,
  EVALUATION_QUERIES,
} = require("../reservationKnowledgeBase");
const {
  createLocalSemanticEmbedder,
  cosineSimilarity,
  createSemanticSearchService,
} = require("../semanticSearch");
const { createApp } = require("../server");

test("Chunking & metadata: splits policy docs by section with overlap and domain metadata", () => {
  const docs = buildPolicyDocuments();
  assert.equal(docs.length, 4);

  const chunks = buildKnowledgeChunks(docs);
  assert.equal(chunks.length, 8);

  for (const chunk of chunks) {
    assert.match(chunk.chunkId, /^policy-[a-z-]+#chunk-\d+$/);
    assert.ok(chunk.metadata.category);
    assert.ok(chunk.metadata.endpoint);
    assert.ok(Array.isArray(chunk.metadata.statusCodes));
    assert.ok(chunk.metadata.wordCount > 0);
  }

  // Sliding-window overlap test when a section exceeds maxWords
  const longDoc = {
    docId: "policy-test-long",
    title: "Long Policy",
    category: "availability",
    sourceType: "policy",
    endpoint: "GET /api/availability",
    statusCodes: [200],
    content: "## Overflow\n" + Array.from({ length: 30 }, (_, i) => `word${i}`).join(" "),
  };
  const split = chunkDocument(longDoc, { maxWords: 15, overlapWords: 5 });
  assert.equal(split.length, 3);
  assert.ok(split[0].text.includes("word14"));
  assert.ok(split[1].text.includes("word10")); // 5-word overlap preserved
});

test("Vector retrieval & metadata filtering: ranks relevant chunks and respects category/statusCode filters", async () => {
  const chunks = buildKnowledgeChunks();
  const embedder = createLocalSemanticEmbedder({ dimensions: 256 });
  const service = createSemanticSearchService({ chunks, embedder });

  const vecA = await embedder.embedText("Party size limit is 10 guests");
  const vecB = await embedder.embedText("Dietary PDF upload requires authentication");
  assert.equal(vecA.length, 256);
  assert.ok(cosineSimilarity(vecA, vecA) > 0.999);
  assert.ok(cosineSimilarity(vecA, vecB) < 0.7);

  // Filtered search strictly returns only cancellation chunks
  const filtered = await service.search("booking rules", {
    topK: 5,
    filter: { category: "cancellation" },
  });
  assert.equal(filtered.results.length, 2);
  for (const hit of filtered.results) {
    assert.equal(hit.metadata.category, "cancellation");
  }

  // Status-code filter returns chunks matching 415 Unsupported Media Type
  const statusFiltered = await service.search("upload failed", {
    topK: 5,
    filter: { statusCode: 415 },
  });
  assert.ok(statusFiltered.results.length >= 1);
  for (const hit of statusFiltered.results) {
    assert.ok(hit.metadata.statusCodes.includes(415));
  }
});

test("Evaluation suite: all 3 paraphrased reservation queries match expected rule chunks at Top-1", async () => {
  const chunks = buildKnowledgeChunks();
  const service = createSemanticSearchService({ chunks });

  const report = await service.evaluate(EVALUATION_QUERIES);
  assert.equal(report.total, 3);
  assert.equal(report.top1Passed, 3);
  assert.equal(report.top1Accuracy, 1);

  for (const outcome of report.outcomes) {
    assert.equal(outcome.top1Matched, true, `Failed eval ${outcome.id}: got ${outcome.actualTop1ChunkId}`);
    assert.ok(outcome.actualTop1Score > 0.35);
  }
});

test("Integration (POST /api/search/semantic): returns ranked semantic matches and validates input", async (t) => {
  const app = createApp();
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  // 1. Valid semantic query across cancellation policy
  const okRes = await fetch(`${baseUrl}/api/search/semantic`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      query: "Is it too late to drop a 7 PM reservation at 5:30 PM?",
      topK: 2,
    }),
  });
  assert.equal(okRes.status, 200);
  const okBody = await okRes.json();
  assert.equal(okBody.success, true);
  assert.equal(okBody.indexedChunks, 8);
  assert.equal(okBody.results.length, 2);
  assert.equal(okBody.results[0].chunkId, "policy-cancellation#chunk-0");
  assert.equal(okBody.results[0].metadata.cutoffHours, 2);

  // 2. Empty query returns 400 Bad Request
  const emptyRes = await fetch(`${baseUrl}/api/search/semantic`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query: "   " }),
  });
  assert.equal(emptyRes.status, 400);
  const emptyBody = await emptyRes.json();
  assert.equal(emptyBody.success, false);

  // 3. Invalid topK returns 400 Bad Request
  const badTopKRes = await fetch(`${baseUrl}/api/search/semantic`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query: "party size", topK: 99 }),
  });
  assert.equal(badTopKRes.status, 400);
});
