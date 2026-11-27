// TF-IDF векторы и косинусная близость. Небольшие объёмы данных мероприятия
// (сотни докладов/участников/вопросов) позволяют держать всё в памяти и
// пересобирать индекс за миллисекунды.
import { terms, trigrams, jaccard } from './text.js';

export function cosine(a, b) {
  if (!a.size || !b.size) return 0;
  const [small, big] = a.size < b.size ? [a, b] : [b, a];
  let dot = 0;
  for (const [t, w] of small) {
    const v = big.get(t);
    if (v) dot += w * v;
  }
  return dot;
}

export class TfIdfIndex {
  constructor() {
    this.docs = new Map(); // id -> { termsList, meta }
    this.df = new Map();
    this.vectors = new Map();
    this.dirty = true;
  }

  add(id, text, meta = {}) {
    this.docs.set(id, { tokens: terms(text), text, meta });
    this.dirty = true;
    return this;
  }

  get size() {
    return this.docs.size;
  }

  build() {
    if (!this.dirty) return this;
    this.df.clear();
    for (const { tokens } of this.docs.values()) {
      for (const t of new Set(tokens)) this.df.set(t, (this.df.get(t) || 0) + 1);
    }
    this.vectors.clear();
    for (const [id, { tokens }] of this.docs) this.vectors.set(id, this.#vectorize(tokens));
    this.dirty = false;
    return this;
  }

  idf(term) {
    const n = this.docs.size;
    return Math.log((n + 1) / ((this.df.get(term) || 0) + 1)) + 1;
  }

  #vectorize(tokens) {
    const tf = new Map();
    for (const t of tokens) tf.set(t, (tf.get(t) || 0) + 1);
    const vec = new Map();
    let norm = 0;
    for (const [t, c] of tf) {
      const w = (1 + Math.log(c)) * this.idf(t);
      vec.set(t, w);
      norm += w * w;
    }
    norm = Math.sqrt(norm) || 1;
    for (const [t, w] of vec) vec.set(t, w / norm);
    return vec;
  }

  vector(text) {
    this.build();
    return this.#vectorize(terms(text));
  }

  vectorOf(id) {
    this.build();
    return this.vectors.get(id) || new Map();
  }

  /** Поиск: косинус по TF-IDF + немного триграмм для устойчивости к опечаткам. */
  search(query, { k = 5, minScore = 0.05, filter } = {}) {
    this.build();
    const qv = this.vector(query);
    const qg = trigrams(query);
    const results = [];
    for (const [id, doc] of this.docs) {
      if (filter && !filter(doc.meta, id)) continue;
      const cos = cosine(qv, this.vectors.get(id));
      const tri = cos > 0 || qg.size < 40 ? jaccard(qg, trigrams(doc.text.slice(0, 400))) : 0;
      const score = cos * 0.85 + tri * 0.15;
      if (score >= minScore) results.push({ id, score, meta: doc.meta });
    }
    return results.sort((a, b) => b.score - a.score).slice(0, k);
  }

  /** Термины, общие для двух векторов, отсортированные по вкладу. */
  static sharedTerms(a, b, limit = 5) {
    const shared = [];
    for (const [t, w] of a) {
      const v = b.get(t);
      if (v) shared.push([t, w * v]);
    }
    return shared.sort((x, y) => y[1] - x[1]).slice(0, limit).map(([t]) => t);
  }

  /** Самые «весомые» термины корпуса — для облака тем. */
  topTerms(limit = 30) {
    this.build();
    const score = new Map();
    for (const vec of this.vectors.values()) {
      for (const [t, w] of vec) score.set(t, (score.get(t) || 0) + w);
    }
    return [...score.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit);
  }
}

/** Гибридная близость двух коротких текстов (вопросов): слова + триграммы. */
export function textSimilarity(index, a, b) {
  const cos = cosine(index.vector(a), index.vector(b));
  const tri = jaccard(trigrams(a), trigrams(b));
  return cos * 0.7 + tri * 0.3;
}
