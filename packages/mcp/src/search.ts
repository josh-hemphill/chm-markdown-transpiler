import type { ServerDocs, ServerTopic } from "@chm-md/corpus/prepared";

const tokens = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
type Document = { topic: ServerTopic; text: string; length: number };

// BM25 over sections. Aggregate by best section so long manuals do not
// monopolize the result list with near-identical matches.
export function buildSearch(corpus: ServerDocs) {
  // Append (document index, frequency) pairs in traversal order.
  const docs: Document[] = [];
  const postings = new Map<string, number[]>();
  let count = 0,
    length = 0;
  for (const topic of corpus.topics.values()) {
    for (const { text } of topic.sections) {
      const words = tokens([topic.title, ...topic.keywords, text].join(" "));
      const doc = { topic, text, length: words.length };
      docs.push(doc);
      const index = count++;
      length += words.length;
      for (const word of words) {
        let list = postings.get(word);
        if (!list) {
          list = [];
          postings.set(word, list);
        }
        if (list.at(-2) === index) list[list.length - 1] = list.at(-1)! + 1;
        else list.push(index, 1);
      }
    }
  }
  return (query: string) => {
    const scores = new Map<Document, number>();
    const words = new Set(tokens(query));
    for (const word of words) {
      const list = postings.get(word);
      if (!list) continue;
      const idf = Math.log(1 + (count - list.length / 2 + 0.5) / (list.length / 2 + 0.5));
      for (let i = 0; i < list.length; i += 2) {
        const doc = docs[list[i]!]!,
          tf = list[i + 1]!;
        const score = (idf * tf * 2.2) / (tf + 1.2 * (0.25 + (0.75 * doc.length * count) / length));
        scores.set(doc, (scores.get(doc) ?? 0) + score);
      }
    }
    const best = new Map<
      string,
      { topicId: string; title: string; breadcrumb: string[]; score: number; snippet: string }
    >();
    for (const [{ topic, text }, score] of scores) {
      if ((best.get(topic.topicId)?.score ?? 0) >= score) continue;
      const lower = text.toLowerCase();
      const hits = [...words].map((w) => lower.indexOf(w)).filter((i) => i >= 0);
      const offset = hits.length ? Math.max(0, Math.min(...hits) - 60) : 0;
      best.set(topic.topicId, {
        topicId: topic.topicId,
        title: topic.title,
        breadcrumb: topic.tocPaths[0] ?? [],
        score,
        snippet: text.slice(offset, offset + 240),
      });
    }
    return [...best.values()].sort((a, b) => b.score - a.score || (a.topicId < b.topicId ? -1 : 1));
  };
}
