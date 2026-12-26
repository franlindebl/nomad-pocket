// Retrieval-augmented generation over the installed ZIM library.
// question (or the model's own query) → keyword queries → libzim full-text search
// across archives (English archives with the model's English query when a Spanish question has one,
// ranked against it, then merged), plus articles named after the question (exact path), plus passages of the
// archives' PDF documents (the library's document index) and the user's family plan → fetch
// top articles → chunk →
// BM25 over chunks and passages → drop chunks that barely share terms with the question →
// pack the best within the model's context budget → numbered sources, cited as [n]. The emergency guide's
// cards on the question (short official texts, src/features/guide) are ranked on their own and go first.
import { getItem, listItems } from '@/features/content/items';
import { guideCards, guideIndex } from '@/features/guide/guide';
import { GUIDE_SOURCE, sourceCards } from '@/features/guide/guide-core';
import { searchDocuments, type DocHit } from '@/features/library/documents';
import { getArticleHtml, getArticleText, search, type ZimSearchHit } from '@/features/library/zim';
import { PLAN_SOURCE, planPassages } from '@/features/prepare/passages';
import { usePrepare } from '@/features/prepare/store';

import {
  archiveLanguage,
  buildTitleCandidates,
  chunkText,
  mergeRanked,
  normalize,
  planRetrieval,
  readableDocTitle,
  packContext,
  rankChunks,
  relevantChunks,
  type Chunk,
  type Lang,
  type PackedSource,
  type RetrievalPlan,
  type Scored,
  type SourceRef,
  type Turn,
} from './rag-core';

export type RetrievalResult = {
  /** No ZIM archives installed at all. */
  noLibrary: boolean;
  sources: PackedSource[];
  /** Passages were found but none fits the context budget (a very long question): not "nothing found". */
  overflow?: boolean;
};

/**
 * Hits per archive and query. Every archive gets its share: with 8 hits in all, merged round-robin, the
 * Spain kit's 13 archives left the five oldest installs (water, CDC, medicine guides…) out of every answer.
 */
const HITS_PER_ARCHIVE = 3;
/** Hits read to find MAX_ARTICLES distinct articles (several hits can redirect to one). */
const MAX_HITS = 18;
const MAX_ARTICLES = 8;
const ARTICLE_CHARS = 9000;
const CHUNK_SIZE = 650;
const CHUNK_OVERLAP = 120;
/** Articles titled after the question go before the full-text hits (one hit high in every query scores ~0.05). */
const TITLE_BONUS = 0.1;
/** Passages of PDF documents (guides, manuals) ranked with the article chunks. */
const DOC_PASSAGES = 8;

const keyOf = (itemId: string, path: string) => `${itemId}\u0000${path}`;

export function libraryItemIds(): string[] {
  return listItems('zim').map((i) => i.id);
}

/** For a question outside the guide's languages, prefer English unless only Spanish archives are installed. */
export function keywordLanguage(): Lang {
  const langs = listItems('zim').map((item) => archiveLanguage(item.language));
  return langs.includes('es') && !langs.includes('en') ? 'es' : 'en';
}

/** Whether there is anything to search: archives, the guide, or a family plan with something written in it. */
export function hasLibrary(): boolean {
  return libraryItemIds().length > 0 || guideCards().length > 0 || planPassages(usePrepare.getState(), 'en').length > 0;
}

/** Reciprocal-rank fusion of the hit lists of several queries, each with a bonus for its hits. */
function fuseHits(lists: { hits: ZimSearchHit[]; bonus: number }[]): ZimSearchHit[] {
  const score = new Map<string, { hit: ZimSearchHit; s: number }>();
  lists.forEach(({ hits, bonus }) => {
    hits.forEach((hit, rank) => {
      const k = keyOf(hit.itemId, hit.path);
      const add = 1 / (60 + rank) + bonus;
      const prev = score.get(k);
      if (prev) prev.s += add;
      else score.set(k, { hit, s: add });
    });
  });
  return [...score.values()].sort((a, b) => b.s - a.s).map((x) => x.hit);
}

/** Articles whose path is one of the titles ("First aid" → First_aid), redirects resolved, in title order. */
async function titleHits(itemIds: string[], titles: string[]): Promise<ZimSearchHit[]> {
  const found = await Promise.all(
    titles.map((t) =>
      Promise.all(itemIds.map(async (itemId) => ({ itemId, a: await getArticleHtml(itemId, t.replace(/ /g, '_')).catch(() => null) }))),
    ),
  );
  return found.flat().flatMap(({ itemId, a }) => (a ? [{ itemId, path: a.path, title: a.title }] : []));
}

/** The first alternative of each group that some archive has ("Burn" before "Burns", a surname page). */
async function firstTitleHits(itemIds: string[], groups: string[][]): Promise<ZimSearchHit[]> {
  const found = await Promise.all(
    groups.map(async (alts) => {
      for (const t of alts) {
        const hits = await titleHits(itemIds, [t]);
        if (hits.length) return hits;
      }
      return [];
    }),
  );
  return found.flat();
}

export type RetrieveOptions = {
  /** Earlier turns, to fill in the topic of a follow-up question. */
  history?: Turn[];
  /** Search keywords chosen by the model (tool call / router); replaces the question's. */
  query?: string;
  /** English keywords for a Spanish question (the tool's `query_en`): searched in the English archives. */
  queryEn?: string;
  /** Machine-translated search text is not reliable enough to select a vital protocol. */
  translated?: boolean;
  itemIds?: string[];
};

type Gathered = { ranked: Scored<Chunk>[]; refs: Map<string, SourceRef> };

/**
 * One language's half of a search: libzim hits and articles named after the question, document passages
 * and `extra` passages (the family plan), chunked and ranked against `plan`. `leads`: when no chunk shares a
 * word with the question, fall back to the article leads (the engine matched by stemming or synonyms).
 */
async function gather(itemIds: string[], plan: RetrievalPlan, extra: { key: string; ref: SourceRef; title: string; text: string }[], leads: boolean): Promise<Gathered> {
  const { queries, rankText, relevanceTexts } = plan;
  const [first, second] = buildTitleCandidates(relevanceTexts[0]);
  const [lists, titled, passages] = itemIds.length
    ? await Promise.all([
        Promise.all(
          queries.map((q) => search(itemIds, q, itemIds.length * HITS_PER_ARCHIVE, HITS_PER_ARCHIVE).catch(() => [] as ZimSearchHit[])),
        ),
        titleHits(itemIds, first).then(async (hits) => (hits.length ? hits : firstTitleHits(itemIds, second))),
        searchDocuments(itemIds, queries, DOC_PASSAGES).catch(() => [] as DocHit[]),
      ])
    : [[] as ZimSearchHit[][], [] as ZimSearchHit[], [] as DocHit[]];
  const hits = fuseHits([
    { hits: titled, bonus: TITLE_BONUS },
    // Earlier (more specific) queries weigh a bit more.
    ...lists.map((hits, qi) => ({ hits, bonus: qi === 0 ? 0.002 : 0 })),
  ]).slice(0, MAX_HITS);

  const refs = new Map<string, SourceRef>();
  const chunks: Chunk[] = [];
  const articles = await Promise.all(
    hits.map(async (h) => ({ hit: h, article: await getArticleText(h.itemId, h.path, ARTICLE_CHARS).catch(() => null) })),
  );
  const named = new Set(titled.map((h) => keyOf(h.itemId, h.path)));
  // One copy of an article two archives share (medicine Wikipedia is part of the full one): the second
  // took an article slot and room in the prompt in 21 of 50 answers.
  const titles = new Set<string>();
  for (const { hit, article } of articles) {
    if (refs.size >= MAX_ARTICLES) break;
    const text = article?.text || hit.snippet;
    if (!text) continue;
    // Redirect pages ("Prince Michael Jackson" → "Michael Jackson") count once, as their target.
    const path = article?.path ?? hit.path;
    const key = keyOf(hit.itemId, path);
    if (refs.has(key)) continue;
    const title = article?.title || hit.title;
    const titleKey = normalize(title);
    if (titles.has(titleKey)) continue;
    titles.add(titleKey);
    const hitRank = refs.size;
    refs.set(key, { itemId: hit.itemId, path, title });
    chunkText(text, CHUNK_SIZE, CHUNK_OVERLAP).forEach((c, index) => chunks.push({ sourceKey: key, title, text: c, index, hitRank, named: named.has(key) }));
  }

  // A document passage is its own source per page, so its citation says where to look.
  passages.forEach((p, rank) => {
    const key = `${keyOf(p.itemId, p.path)}\u0000${p.page}`;
    if (!refs.has(key)) refs.set(key, { itemId: p.itemId, path: p.path, title: readableDocTitle(p.title, getItem(p.itemId)?.title ?? ''), page: p.page });
    // Distinct indexes (packContext keeps one chunk per index): a page can give two passages.
    chunks.push({ sourceKey: key, title: p.title, text: p.text, index: 1 + rank, hitRank: rank });
  });

  for (const p of extra) {
    refs.set(p.key, p.ref);
    chunks.push({ sourceKey: p.key, title: p.title, text: p.text, index: 0 });
  }

  let ranked = rankChunks(rankText, chunks, 16);
  if (ranked.length) {
    // Chunks that only share a word or two with a longer question are about something else.
    ranked = relevantChunks(relevanceTexts, ranked);
  } else if (leads && chunks.length) {
    ranked = chunks.filter((c) => c.index === 0).map((c, i) => ({ item: c, score: 1 / (i + 1) }));
  }
  return { ranked, refs };
}

/** The guide's cards on the question, chunked and ranked like articles: their own list, so they lead the merge. */
function guideRanked(plan: RetrievalPlan, lang: Lang, translated = false): Gathered {
  const refs = new Map<string, SourceRef>();
  const chunks: Chunk[] = [];
  sourceCards(guideIndex(lang), plan.rankText).forEach((card, hitRank) => {
    if (translated && card.vital) return;
    const key = keyOf(GUIDE_SOURCE, card.id);
    const { title, body } = card[lang];
    refs.set(key, { itemId: GUIDE_SOURCE, path: card.id, title });
    chunkText(body, CHUNK_SIZE, CHUNK_OVERLAP).forEach((text, index) => chunks.push({ sourceKey: key, title, text, index, hitRank, named: true }));
  });
  const ranked = chunks.length ? rankChunks(plan.rankText, chunks, 4) : [];
  // A translated question can pick up generic words ("city" → a city-wide blackout).
  // Before putting a guide above an exact article, require the same overlap as for the library.
  return { ranked: translated ? relevantChunks(plan.relevanceTexts, ranked) : ranked, refs };
}

export async function retrieve(question: string, lang: Lang, budgetChars: number, opts: RetrieveOptions = {}): Promise<RetrievalResult> {
  const itemIds = opts.itemIds ?? libraryItemIds();
  const plan = planPassages(usePrepare.getState(), lang);
  // No archives: the guide and the family plan are still searched.
  if (!itemIds.length && !plan.length && !guideCards().length) return { noLibrary: true, sources: [] };

  const history = opts.history ?? [];
  // A model's query in another language than the question ("purificación de agua" for an English
  // question, "meeting point" for a Spanish one) finds nothing in that library: planRetrieval
  // keeps the question's own words whenever the query isn't positively in its language.
  const own = planRetrieval(question, history, lang, opts.query);
  const guide = guideRanked(own, lang, opts.translated);
  // With an English query for a Spanish question, English archives are searched and ranked with it
  // instead of Spanish words they never contain; the rest take the question's words, as before.
  const queryEn = lang === 'es' ? opts.queryEn?.trim() : undefined;
  const english = queryEn ? itemIds.filter((id) => archiveLanguage(getItem(id)?.language) === 'en') : [];
  const rest = english.length ? itemIds.filter((id) => !english.includes(id)) : itemIds;
  // The family plan (meeting points, contacts, health, home notes) competes like any source.
  const planChunks = plan.map((p) => ({
    key: `${PLAN_SOURCE}\u0000${p.section}`,
    ref: { itemId: PLAN_SOURCE, path: p.section, title: p.title },
    title: p.title,
    text: p.text,
  }));
  const groups = await Promise.all([
    guide,
    gather(rest, own, planChunks, true),
    english.length ? gather(english, planRetrieval(queryEn!, [], 'en'), [], false) : null,
  ]);
  const refs = new Map(groups.flatMap((g) => (g ? [...g.refs] : [])));
  const ranked = mergeRanked(groups.flatMap((g) => (g ? [g.ranked] : [])));
  const { sources } = packContext(ranked, (k) => refs.get(k), budgetChars, 3);
  // Found, but nothing fits the budget (a very long question): don't claim the library has nothing.
  return { noLibrary: false, sources, overflow: !sources.length && ranked.length > 0 };
}
