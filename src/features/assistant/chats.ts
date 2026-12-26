// Assistant conversations: persistence (chat_sessions / chat_messages) and the
// in-memory chat state, including the streaming answer and the send/stop flow.
import { create } from 'zustand';
import { persist } from 'zustand/middleware';

import { db, parseJson } from '@/db';
import { guideIndex } from '@/features/guide/guide';
import { GUIDE_SOURCE, cardAnswer, vitalCard } from '@/features/guide/guide-core';
import { emergencyNumber } from '@/features/maps/emergency';
import { hasSearchIndex } from '@/features/maps/places';
import { speak } from '@/features/maps/voice';
import { uid } from '@/lib/format';
import { HEALTH_FEATURES } from '@/lib/health';
import { kvStorage } from '@/lib/kv';
import { useSettings } from '@/stores/settings';

import { EngineUnavailableError, stopGeneration, withEngine, type SearchTool } from './engine';
import { errorFor } from './errors';
import { aboutHereQuestion, mapCardSpeech, mapCardText, placeChips, previousOf, runMapIntent, withChoice, type MapCard } from './map-answer';
import { intentFromModel, MAP_ROUTER_RULES, MAP_TOOL_NAME, MAP_TOOL_RULE, mapToolSpec, parseMapIntent, parseMapToolArgs, type MapModelArgs } from './map-intent-core';
import { hasLibrary, keywordLanguage, retrieve } from './rag';
import {
  buildRagUserMessage,
  buildRouterPrompt,
  buildToolResult,
  estimateTokens,
  guardNotFound,
  guessIntent,
  isHealthQuestion,
  keywordPrompt,
  languageEvidence,
  literalTopic,
  parseToolArgs,
  questionLanguage,
  SEARCH_TOOL_NAME,
  NO_LIBRARY_ANSWER,
  NO_MODEL_ANSWER,
  noHealthAnswer,
  NOT_FOUND_ANSWER,
  ragMessageFrame,
  replyTurn,
  ROUTER_INSTRUCTIONS,
  searchToolSpec,
  sourcesToShow,
  systemPrompt,
  tokensToChars,
  trimHistory,
  type Turn,
} from './rag-core';
import { replyOptions } from './reply-language';
import { useSystemModel } from './system';

/** `page`: the page of a PDF document the answer drew on. */
export type MessageSource = { n: number; itemId: string; path: string; title: string; page?: number };

export type ChatMessage = {
  id: string;
  sessionId: string;
  role: 'user' | 'assistant';
  content: string;
  sources: MessageSource[];
  createdAt: number;
  /**
   * Whether the library was searched for this answer. Only known for answers given in
   * this session (not stored): an answer without it gets a "Search my library" button.
   */
  searched?: boolean;
  /** A map answer (docs/ASSISTANT_MAP_PLAN.md): the card is shown instead of the text. */
  map?: MapCard | null;
};

export type ChatSession = {
  id: string;
  title: string;
  modelId: string | null;
  createdAt: number;
  updatedAt: number;
  /** First characters of the last message, for the list. */
  preview?: string;
};

export type Phase = 'loading' | 'thinking' | 'searching' | 'searchingGuide' | 'searchingMap' | 'generating';

export type Streaming = {
  sessionId: string;
  /** Id the assistant message will be stored with. */
  messageId: string;
  text: string;
  phase: Phase;
  loadProgress: number;
  sources: MessageSource[];
  map?: MapCard | null;
};

// ---------------------------------------------------------------------------
// Persistence

type SessionRow = { id: string; title: string; model_id: string | null; created_at: number; updated_at: number; preview: string | null };
type MessageRow = {
  id: string;
  session_id: string;
  role: 'user' | 'assistant';
  content: string;
  sources: string | null;
  map: string | null;
  created_at: number;
};

export function listSessions(): ChatSession[] {
  return db()
    .getAllSync<SessionRow>(
      `SELECT s.*, (SELECT content FROM chat_messages m WHERE m.session_id = s.id ORDER BY created_at DESC LIMIT 1) AS preview
       FROM chat_sessions s ORDER BY updated_at DESC`,
    )
    .map((r) => ({ id: r.id, title: r.title, modelId: r.model_id, createdAt: r.created_at, updatedAt: r.updated_at, preview: r.preview ? plainPreview(r.preview) : undefined }));
}

/** First line-ish of a message without Markdown markers, for the conversation list. */
function plainPreview(text: string): string {
  return text
    .replace(/^\s*(#{1,6}|[-*•+]|\d+[.)]|>)\s+/gm, '')
    .replace(/[*_`]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140);
}

export function loadMessages(sessionId: string): ChatMessage[] {
  return db()
    .getAllSync<MessageRow>('SELECT * FROM chat_messages WHERE session_id = ? ORDER BY created_at', sessionId)
    .map((r) => ({
      id: r.id,
      sessionId: r.session_id,
      role: r.role,
      content: r.content,
      sources: parseJson<MessageSource[]>(r.sources, []),
      map: parseJson<MapCard | null>(r.map, null),
      createdAt: r.created_at,
    }));
}

function insertMessage(m: ChatMessage) {
  db().runSync(
    'INSERT OR REPLACE INTO chat_messages (id, session_id, role, content, sources, map, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    m.id,
    m.sessionId,
    m.role,
    m.content,
    m.sources.length ? JSON.stringify(m.sources) : null,
    m.map ? JSON.stringify(m.map) : null,
    m.createdAt,
  );
  db().runSync('UPDATE chat_sessions SET updated_at = ? WHERE id = ?', m.createdAt, m.sessionId);
}

function createSession(title: string, modelId: string | null): ChatSession {
  const now = Date.now();
  const s: ChatSession = { id: uid(), title, modelId, createdAt: now, updatedAt: now };
  db().runSync('INSERT INTO chat_sessions (id, title, model_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', s.id, s.title, s.modelId, now, now);
  return s;
}

export function deleteSession(id: string) {
  const d = db();
  d.runSync('DELETE FROM chat_messages WHERE session_id = ?', id);
  d.runSync('DELETE FROM chat_sessions WHERE id = ?', id);
  const st = useChat.getState();
  if (st.streaming?.sessionId === id) stopAnswer().catch(() => {});
  useChat.setState({
    sessions: listSessions(),
    ...(st.activeSessionId === id ? { activeSessionId: null, messages: [], error: null } : {}),
  });
}

function titleFrom(question: string): string {
  const t = question.replace(/\s+/g, ' ').trim();
  return t.length > 60 ? `${t.slice(0, 57).trimEnd()}…` : t;
}

// ---------------------------------------------------------------------------
// State

type ChatState = {
  sessions: ChatSession[];
  activeSessionId: string | null;
  messages: ChatMessage[];
  streaming: Streaming | null;
  error: string | null;
  /** An answer that arrived whole (a guide card), to show from its top: the chat scrolls to it once, then clears it. */
  reveal: string | null;
  /** Ground answers in the offline library (RAG). Persisted. */
  useLibrary: boolean;
  setUseLibrary: (v: boolean) => void;
};

export const useChat = create<ChatState>()(
  persist(
    (set) => ({
      sessions: [],
      activeSessionId: null,
      messages: [],
      streaming: null,
      error: null,
      reveal: null,
      useLibrary: true,
      setUseLibrary: (useLibrary) => set({ useLibrary }),
    }),
    {
      name: 'assistant',
      storage: kvStorage(),
      partialize: ({ useLibrary }) => ({ useLibrary }),
    },
  ),
);

export function refreshSessions() {
  useChat.setState({ sessions: listSessions() });
}

/**
 * Shows a conversation. An answer being written elsewhere keeps going: `answer()` stores it in
 * its own conversation, and the others can't send until it ends (one engine at a time).
 */
export function openSession(id: string | null) {
  useChat.setState({ activeSessionId: id, messages: id ? loadMessages(id) : [], error: null });
}

export function newChat() {
  openSession(null);
}

// ---------------------------------------------------------------------------
// Send / stop

const MAX_ANSWER_TOKENS = 768;
const SYSTEM_ANSWER_TOKENS = 600;
const UI_THROTTLE_MS = 60;
// What declaring search_library costs in the prompt: the JSON schema (with query_en for Spanish)
// plus the template's own tool instructions (~250 tokens in Qwen's).
const TOOL_PROMPT_TOKENS = 420;
// What declaring search_map adds: its schema and the system prompt's line about it.
const MAP_TOOL_TOKENS = 280;

function patchStreaming(patch: Partial<Streaming>) {
  const s = useChat.getState().streaming;
  if (s) useChat.setState({ streaming: { ...s, ...patch } });
}

/** `spoken`: dictated; a map answer is then read aloud too (hands busy: driving, walking). */
export async function sendMessage(question: string, opts: { spoken?: boolean } = {}) {
  const text = question.trim();
  const st = useChat.getState();
  if (!text || st.streaming) return;
  const modelId = useSettings.getState().aiModelId;

  let sessionId = st.activeSessionId;
  if (!sessionId) {
    sessionId = createSession(titleFrom(text), modelId).id;
  }
  const earlier = sessionId === st.activeSessionId ? st.messages : [];
  const userMsg: ChatMessage = { id: uid(), sessionId, role: 'user', content: text, sources: [], createdAt: Date.now() };
  insertMessage(userMsg);
  useChat.setState({ activeSessionId: sessionId, messages: [...earlier, userMsg], error: null, sessions: listSessions() });
  await answer(sessionId, text, toTurns(earlier), false, undefined, opts.spoken);
}

/**
 * Answers the question behind `messageId` (an answer given without the library) again,
 * this time searching the library: the "Search my library" button under it.
 */
export async function searchLibraryFor(messageId: string) {
  const st = useChat.getState();
  if (st.streaming || !st.activeSessionId) return;
  const i = st.messages.findIndex((m) => m.id === messageId);
  const question = st.messages[i - 1];
  if (i < 1 || st.messages[i].role !== 'assistant' || question?.role !== 'user') return;
  // Hidden while the new answer is written; only deleted once that one is stored.
  useChat.setState({ messages: st.messages.slice(0, i), error: null });
  await answer(st.activeSessionId, question.content, toTurns(st.messages.slice(0, i - 1)), true, st.messages[i]);
}

/**
 * Regenerate: answers the question behind the last answer again, with the same model (the active
 * one) and the same retrieval choice (searching the library if that answer did). The old answer
 * stays hidden until the new one is stored, and comes back if the new one ends up empty.
 */
export async function regenerateLast() {
  const st = useChat.getState();
  const i = st.messages.length - 1;
  const old = st.messages[i];
  const question = st.messages[i - 1];
  if (st.streaming || !st.activeSessionId || i < 1 || old.role !== 'assistant' || question?.role !== 'user') return;
  useChat.setState({ messages: st.messages.slice(0, i), error: null });
  await answer(st.activeSessionId, question.content, toTurns(st.messages.slice(0, i - 1)), old.searched === true, old);
}

/** Retry after a failed answer: resends the last question (already stored) without duplicating it. */
export async function retryLast() {
  const st = useChat.getState();
  const last = st.messages[st.messages.length - 1];
  if (st.streaming || !st.activeSessionId || last?.role !== 'user') return;
  useChat.setState({ error: null });
  await answer(st.activeSessionId, last.content, toTurns(st.messages.slice(0, -1)), false);
}

function toTurns(messages: ChatMessage[]): Turn[] {
  return messages.map((m) => ({ role: m.role, content: m.content }));
}

/**
 * Generates the assistant's reply to `text`. Whether the library is searched:
 * library off or small talk → no; `forceSearch` → yes; otherwise the model decides
 * when it can (tool call or router), and a question is searched when it can't.
 * `replaces` is an earlier answer to the same question: deleted once this one is
 * stored, shown again if this one ends up empty (stopped early, or failed).
 */
async function answer(sessionId: string, text: string, history: Turn[], forceSearch: boolean, replaces?: ChatMessage, spoken = false) {
  const st = useChat.getState();
  const { aiModelId: modelId, aiReplyLanguage, language: ui } = useSettings.getState();
  const library = st.useLibrary && hasLibrary();
  const streaming: Streaming = { sessionId, messageId: uid(), text: '', phase: 'loading', loadProgress: 0, sources: [] };
  useChat.setState({ streaming });

  const input = questionLanguage(text, history, ui);
  const needsKeywords = input !== 'es' && input !== 'en';
  const lang = needsKeywords ? ui : input;
  const options = replyOptions(aiReplyLanguage, modelId, useSystemModel.getState().info?.languages);
  const reply = options.resolve(input, ui);
  const smallTalk = guessIntent(text, history) === 'chat';
  const health = isHealthQuestion(text);
  let answerText = '';
  let sources: MessageSource[] = [];
  let searched = false;
  let stopped = false;
  let failed: string | null = null;
  const cancelled = () => cancelledAnswers.has(streaming.messageId);

  // A map question (nearest pharmacy, a route, where am I) is answered from the map data, before anything else:
  // with or without a model or a library, and never caught by the health gate (places on the map are general
  // utility, also on Android: docs/ASSISTANT_MAP_PLAN.md). "Search my library" skips it.
  let mapCard: MapCard | null = null;
  const previousCard = forceSearch ? null : lastMapCard(sessionId);
  const mapIntent = forceSearch ? null : parseMapIntent(text, previousOf(previousCard));
  // "¿Qué es este sitio?": the library is asked about the town you're in, in this same answer.
  if (mapIntent?.kind === 'aboutHere') {
    patchStreaming({ phase: 'searchingMap' });
    const about = await aboutHereQuestion(lang).catch(() => null);
    if (about && !cancelled()) {
      useChat.setState({ streaming: null });
      return answer(sessionId, about, history, true, replaces, spoken);
    }
  }
  if (mapIntent) {
    patchStreaming({ phase: 'searchingMap' });
    try {
      mapCard = await runMapIntent(mapIntent, previousCard);
    } catch (e) {
      console.warn('[assistant] map answer failed', e);
    }
    if (mapCard && !cancelled()) {
      answerText = mapCardText(mapCard);
      // A place found by name may still deserve the library's answer ("¿dónde está Toledo?"): offer it.
      searched = mapCard.type !== 'place';
      patchStreaming({ phase: 'generating', text: answerText, map: mapCard });
    }
  }

  // Without health features (src/lib/health.ts) a health question gets a fixed answer, never the model's.
  const noHealth = !mapCard && !HEALTH_FEATURES && health;
  // A question with "Use my library" on but nothing installed to look in: no answer from memory.
  const noLibrary = !mapCard && !noHealth && st.useLibrary && !library && !smallTalk;
  if (noHealth) {
    answerText = noHealthAnswer(reply, emergencyNumber().number);
    patchStreaming({ phase: 'generating', text: answerText });
  } else if (noLibrary) {
    answerText = NO_LIBRARY_ANSWER[reply];
    patchStreaming({ phase: 'generating', text: answerText });
  }
  // A vital protocol (CPR, choking, bleeding, bleach doses…) is answered with the guide's card, word for word,
  // with or without a model: the 4B model's paraphrases put CPR on the side and halved the bleach.
  // Only the user's own words, never a generated search query, may select a standalone protocol.
  const vital = !mapCard && !noHealth && !noLibrary && !smallTalk ? vitalCard(guideIndex(lang), text, history) : null;
  if (vital) {
    // The card is found at once, but a whole page appearing in an instant reads as a glitch: a short "searching
    // the guide" first, then the card, shown from its top (`reveal`).
    patchStreaming({ phase: 'searchingGuide' });
    await new Promise((resolve) => setTimeout(resolve, GUIDE_PAUSE_MS));
    if (!cancelled()) {
      const here = emergencyNumber();
      answerText = cardAnswer(vital, lang, here.number, here.country);
      sources = [{ n: 1, itemId: GUIDE_SOURCE, path: vital.id, title: vital[lang].title }];
      searched = true;
      patchStreaming({ phase: 'generating', text: answerText, sources });
    }
  }

  try {
    // Stopped while the map was searched: nothing else runs.
    const mapStopped = !!mapIntent && cancelled();
    if (!mapCard && !mapStopped && !noLibrary && !noHealth && !vital) await withEngine(modelId, async (engine) => {
      await engine.load((p) => patchStreaming({ loadProgress: p }));
      if (cancelled()) return;
      if (!options.choices.includes(reply)) {
        failed = 'language';
        return;
      }

      // Decide whether to search. With maps installed the model may also send a map question the parser missed to
      // the map (search_map, or the router's map fields): only alongside the library search, which already makes it
      // decide (no extra pass for the rest).
      const canMap = !forceSearch && hasSearchIndex();
      /** Answers with a map card from what the model said; false when that isn't something the map can answer. */
      const answerFromMap = async (said: MapModelArgs): Promise<boolean> => {
        // The question must name what it wants (a kind of place, or what it is for): see intentFromModel.
        const intent = intentFromModel(said, text);
        if (!intent) return false;
        patchStreaming({ phase: 'searchingMap', text: '' });
        let card: MapCard | null = null;
        try {
          card = await runMapIntent(intent, previousCard);
        } catch (e) {
          console.warn('[assistant] map answer failed', e);
        }
        if (!card || cancelled()) return false;
        mapCard = card;
        answerText = mapCardText(card);
        searched = card.type !== 'place';
        patchStreaming({ phase: 'generating', text: answerText, map: card });
        return true;
      };
      let mode: 'chat' | 'search' | 'tools' = 'chat';
      let query: string | undefined;
      let queryEn: string | undefined;
      if (library) {
        if (forceSearch) mode = 'search';
        else if (smallTalk) mode = 'chat';
        else if (needsKeywords) mode = 'search';
        else if (engine.decides === 'tools') mode = 'tools';
        else if (engine.decides === 'router' && engine.route) {
          patchStreaming({ phase: 'thinking' });
          try {
            const d = await engine.route(canMap ? `${ROUTER_INSTRUCTIONS}\n\n${MAP_ROUTER_RULES}` : ROUTER_INSTRUCTIONS, buildRouterPrompt(text, history));
            if (canMap && d.map) {
              const said = { action: d.mapAction, category: d.mapCategory, place: d.mapPlace, destination: d.mapDestination };
              if (await answerFromMap(said)) return;
              if (cancelled()) return;
            }
            // A map question the map couldn't take (an unknown kind of place) is looked up, never answered from memory.
            mode = d.search || (canMap && d.map) ? 'search' : 'chat';
            query = d.query.trim() || undefined;
            // Apple's router often writes English keywords for a Spanish question (21 of 47): useless for the
            // Spanish archives, just right for the English guides.
            if (query && input === 'es' && languageEvidence(query) === 'en') queryEn = query;
          } catch (e) {
            console.warn('[assistant] router failed, searching', e);
            mode = 'search';
          }
          if (cancelled()) return;
        } else mode = 'search';
      }

      // The original question stays in the conversation. Only matching and ranking use the translated keywords.
      const translate = mode === 'search' && needsKeywords;
      const searchLang = translate ? keywordLanguage() : lang;
      let lookup = translate ? literalTopic(text) : text;
      if (lookup === undefined) {
        patchStreaming({ phase: 'thinking' });
        const { system, content } = keywordPrompt(text, history, searchLang);
        const keywords = await engine.generate({
          system,
          messages: [{ role: 'user', content }],
          temperature: 0,
          maxTokens: 48,
          onText: () => {},
        });
        if (cancelled() || keywords.stopped) return;
        lookup = keywords.text.trim().split('\n')[0].trim() || text;
        // A rephrasing request the original-language heuristic missed should stay in the conversation.
        if (!forceSearch && guessIntent(lookup, history) === 'chat') mode = 'chat';
      }
      const lookupHealth = translate && isHealthQuestion(lookup);
      if (!HEALTH_FEATURES && lookupHealth) {
        answerText = noHealthAnswer(reply, emergencyNumber().number);
        patchStreaming({ phase: 'generating', text: answerText });
        return;
      }

      // Token budget: system + history + sources + answer must fit the window.
      const answerTokens = engine.kind === 'system' ? SYSTEM_ANSWER_TOKENS : MAX_ANSWER_TOKENS;
      const rules = { health: health || lookupHealth, library, noHealth: !HEALTH_FEATURES };
      let sys = systemPrompt(reply, mode === 'search' ? 'sources' : mode, rules);
      const offerMap = mode === 'tools' && canMap;
      if (offerMap) sys = `${sys}\n${MAP_TOOL_RULE[lang]}`;
      const toolTokens = mode === 'tools' ? TOOL_PROMPT_TOKENS + (offerMap ? MAP_TOOL_TOKENS : 0) : 0;
      // With sources in the user turn the question goes in twice (once if long), with labels.
      let userTurn = replyTurn(text, input, reply);
      const questionTokens = estimateTokens(mode === 'search' ? ragMessageFrame(text, reply) : userTurn);
      const free = engine.contextTokens - answerTokens - estimateTokens(sys) - questionTokens - toolTokens - 120;
      const historyBudget = tokensToChars(Math.max(0, Math.floor(free * 0.25)));
      const turns = trimHistory(history, historyBudget);
      // Sources get what's left: none when a very long question fills the window.
      const contextBudget = Math.max(0, tokensToChars(free) - turns.reduce((s, t) => s + t.content.length + 16, 0));
      const keep = (r: { sources: { n: number; itemId: string; path: string; title: string; page?: number }[] }) => {
        sources = r.sources.map(({ n, itemId, path, title, page }) => (page ? { n, itemId, path, title, page } : { n, itemId, path, title }));
        searched = true;
        patchStreaming({ sources });
      };

      if (mode === 'search') {
        patchStreaming({ phase: 'searching' });
        const r = await retrieve(lookup, searchLang, contextBudget, translate ? { translated: true } : { history, query, queryEn });
        keep(r);
        if (cancelled()) return;
        // Nothing in the library: say so, never an answer from the model's memory (NOT_FOUND_ANSWER).
        if (!sources.length && !r.overflow) {
          answerText = NOT_FOUND_ANSWER[reply];
          patchStreaming({ phase: 'generating', text: answerText });
          return;
        }
        // Without sources the citation rules would only confuse the model.
        if (sources.length) userTurn = buildRagUserMessage(text, r.sources, reply);
        else sys = systemPrompt(reply, 'chat', rules);
      }
      if (cancelled()) return;

      const searchLibrary = async (q?: string, en?: string): Promise<string | { final: string }> => {
        patchStreaming({ phase: 'searching', text: '' });
        const r = await retrieve(text, lang, contextBudget, { history, query: q || undefined, queryEn: en });
        keep(r);
        patchStreaming({ phase: 'generating' });
        if (!r.sources.length && !r.overflow) return { final: NOT_FOUND_ANSWER[reply] };
        return buildToolResult(r.sources, reply);
      };
      const tools: SearchTool[] = [];
      if (mode === 'tools') {
        tools.push({
          name: SEARCH_TOOL_NAME,
          spec: searchToolSpec(lang),
          run: async (args) => {
            const { query: q, queryEn: en } = parseToolArgs(args);
            return searchLibrary(q, en);
          },
        });
        if (offerMap) {
          tools.push({
            name: MAP_TOOL_NAME,
            spec: mapToolSpec(lang),
            // The card is the answer (no second pass); a call the map can't take searches the library instead.
            run: async (args) => ((await answerFromMap(parseMapToolArgs(args))) ? { final: answerText } : searchLibrary()),
          });
        }
      }
      patchStreaming({ phase: mode === 'tools' ? 'thinking' : 'generating' });

      let last = 0;
      const res = await engine.generate({
        system: sys,
        messages: [...turns, { role: 'user', content: userTurn }],
        maxTokens: answerTokens,
        temperature: 0.5,
        tools,
        onText: (raw) => {
          // An answer that only says "not found" and goes on from memory is cut there.
          const t = guardNotFound(raw, reply);
          answerText = t;
          const now = Date.now();
          // An empty text resets the bubble (a tool call replaced a preamble): never throttle it.
          if (!t || now - last >= UI_THROTTLE_MS) {
            last = now;
            patchStreaming({ text: t });
          }
        },
      });
      answerText = guardNotFound(res.text, reply) || answerText;
      stopped = res.stopped;
    });
  } catch (e) {
    // No model ready: vital questions were answered above from the guide; anything else gets a fixed answer
    // pointing at the model banner, not an error.
    if (e instanceof EngineUnavailableError) {
      answerText = NO_MODEL_ANSWER[reply];
      patchStreaming({ phase: 'generating', text: answerText });
    } else failed = errorFor(e);
  }

  const wasCancelled = cancelled();
  cancelledAnswers.delete(streaming.messageId);
  const cur = useChat.getState();
  const finalText = answerText.trim();
  // A stopped answer reports nothing, and an error only shows in its own conversation (the user
  // may be reading another one by now); one that came out empty (only reasoning, a call to an
  // unknown tool) must not vanish silently.
  if (wasCancelled) failed = null;
  else if (!finalText && !failed && !stopped) failed = 'empty';
  // The conversation may have been deleted while answering.
  const sessionAlive = !!db().getFirstSync('SELECT 1 FROM chat_sessions WHERE id = ?', sessionId);
  // A library answer that names towns the maps have gets "see it on the map" chips (not a vital card, nor an error).
  if (!mapCard && !vital && finalText && sessionAlive && !wasCancelled) {
    try {
      const places = await placeChips(`${text}\n${finalText}`);
      if (places.length) mapCard = { type: 'chips', places };
    } catch (e) {
      console.warn('[assistant] place chips', e);
    }
  }
  if (finalText && sessionAlive) {
    const msg: ChatMessage = {
      id: streaming.messageId,
      sessionId,
      role: 'assistant',
      content: finalText,
      sources: sourcesToShow(finalText, sources),
      createdAt: Date.now(),
      searched,
      map: mapCard,
    };
    insertMessage(msg);
    if (replaces) db().runSync('DELETE FROM chat_messages WHERE id = ?', replaces.id);
    const say = spoken && mapCard ? mapCardSpeech(mapCard) : null;
    if (say) speak(say);
    useChat.setState({
      streaming: null,
      // The conversation may have been reopened meanwhile, reloading the old answer.
      messages: cur.activeSessionId === sessionId ? [...cur.messages.filter((m) => m.id !== replaces?.id), msg] : cur.messages,
      error: cur.activeSessionId === sessionId ? failed : cur.error,
      reveal: (vital || (mapCard && mapCard.type !== 'chips')) && cur.activeSessionId === sessionId ? msg.id : cur.reveal,
      sessions: listSessions(),
    });
  } else {
    const restore = replaces && sessionAlive && cur.activeSessionId === sessionId && !cur.messages.some((m) => m.id === replaces.id);
    useChat.setState({
      streaming: null,
      ...(restore ? { messages: [...cur.messages, replaces] } : {}),
      error: cur.activeSessionId === sessionId ? failed : cur.error,
      sessions: listSessions(),
    });
  }
}

/** The map card of the conversation's last answer, for follow-ups ("¿y en Getafe?", "llévame a la segunda"). */
function lastMapCard(sessionId: string): MapCard | null {
  const st = useChat.getState();
  if (st.activeSessionId !== sessionId) return null;
  const last = [...st.messages].reverse().find((m) => m.role === 'assistant');
  return last?.map ?? null;
}

/**
 * The "which one?" card's option was picked: the same question answered for that place, in the same
 * message (it replaces the card).
 */
export async function chooseMapOption(messageId: string, index: number) {
  const st = useChat.getState();
  const msg = st.messages.find((m) => m.id === messageId);
  if (st.streaming || !msg?.map || msg.map.type !== 'choose') return;
  const intent = withChoice(msg.map, index);
  if (!intent) return;
  const i = st.messages.indexOf(msg);
  const before = [...st.messages.slice(0, i)].reverse().find((m) => m.role === 'assistant')?.map ?? null;
  useChat.setState({
    streaming: { sessionId: msg.sessionId, messageId: msg.id, text: '', phase: 'searchingMap', loadProgress: 0, sources: [] },
    messages: st.messages.filter((m) => m.id !== messageId),
  });
  let card: MapCard | null = null;
  try {
    card = await runMapIntent(intent, before);
  } catch (e) {
    console.warn('[assistant] map answer failed', e);
  }
  const next: ChatMessage = card ? { ...msg, map: card, content: mapCardText(card), searched: true } : msg;
  if (card) db().runSync('UPDATE chat_messages SET content = ?, map = ? WHERE id = ?', next.content, JSON.stringify(card), msg.id);
  const cur = useChat.getState();
  const messages = cur.activeSessionId === msg.sessionId ? [...cur.messages.slice(0, i), next, ...cur.messages.slice(i)] : cur.messages;
  useChat.setState({ streaming: null, messages, reveal: card && cur.activeSessionId === msg.sessionId ? msg.id : cur.reveal });
}

/** How long a guide card "searches" before it shows (it's found at once). */
const GUIDE_PAUSE_MS = 2000;

/** Answers stopped before generation started (ids of their streaming messages). */
const cancelledAnswers = new Set<string>();

/**
 * Marks the answer in progress as stopped. While it loads, routes or searches the engine
 * has nothing to stop yet: `answer()` checks this between steps. Text already written
 * is kept.
 */
export function cancelAnswer() {
  const id = useChat.getState().streaming?.messageId;
  if (id) cancelledAnswers.add(id);
}

export async function stopAnswer() {
  cancelAnswer();
  await stopGeneration();
}

/** The chat has scrolled to the answer in `reveal`. */
export function revealed() {
  useChat.setState({ reveal: null });
}

export function dismissError() {
  useChat.setState({ error: null });
}
