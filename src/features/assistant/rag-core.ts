// Pure retrieval helpers for the assistant's RAG over the offline library:
// tokenizer, light stemming, chunking, BM25 ranking, context packing and prompt
// construction. No React Native or `@/` imports so `node --test` can load it.
import type { ReplyLanguage } from './reply-language.ts';

/** Languages of the built-in guide and plan, not a limit on the model's replies. */
export type Lang = 'es' | 'en';

// ---------------------------------------------------------------------------
// Tokenizer

const STOPWORDS_ES = new Set(
  (
    'a al algo algun alguna algunas alguno algunos ante antes aqui asi aun bajo bien cada casi como con contra cual cuales cuando cuanto cuanta de del desde donde dos el ella ellas ello ellos en entre era eran es esa esas ese eso esos esta estaba estan estar este esto estos fue fueron ha habia han hasta hay la las le les lo los mas me mi mis mucho muy nada ni no nos o otra otras otro otros para pero poco por porque puede pueden que quien quienes se ser si sin sobre son su sus tambien tan tanto te tiene tienen todo todos tu tus un una unas uno unos usted y ya yo hacer hago hace cosa cosas debo debe deberia puedo quiero saber explica explicame dime cual cuales sirve sirven mejor forma manera mientras leve'
  ).split(' '),
);

const STOPWORDS_EN = new Set(
  (
    'a about above after again all also am an and any are as at be because been before being below between both but by can could did do does doing down during each few for from further had has have having he her here hers him his how i if in into is it its itself just me more most my no nor not now of off on once only or other our out over own same she should so some such than that the their them then there these they this those through to too under until up very was we were what when where which while who whom why will with would you your yours tell explain please best way ways thing things know get make need want much many without everything anything something nothing start starting started keep use using minor safe safely really someone somebody happen happens stop long last lasts'
  ).split(' '),
);

/** Lowercase and strip diacritics ("Canción" → "cancion"). */
export function normalize(text: string): string {
  return text.toLowerCase().normalize('NFD').replace(/\p{M}+/gu, '');
}

const WORD_RE = /[\p{L}\p{N}]+/gu;

/** Raw words (normalized), no stopword removal. */
export function words(text: string): string[] {
  return normalize(text).match(WORD_RE) ?? [];
}

export function isStopword(word: string): boolean {
  return STOPWORDS_ES.has(word) || STOPWORDS_EN.has(word);
}

/**
 * Light suffix stemmer shared by Spanish and English: enough to match
 * plurals and common derivations ("quemaduras" ~ "quemadura", "boiling" ~ "boil").
 */
export function stem(word: string): string {
  if (word.length <= 3 || /^\d+$/.test(word)) return word;
  // Each step applies at most one rule and never leaves fewer than 3 letters.
  const steps: [RegExp, string][][] = [
    // Derivational suffixes.
    [
      // The process and the verb meet ("potabilización" ~ "potabilizar" ~ "potabilizo").
      [/(iz|ific)(?:aciones|acion|ar|arl[aeo]s?|ando)$/, '$1'],
      [/(?:aciones|acion)$/, 'ac'],
      [/(?:iciones|icion)$/, 'ic'],
      [/(?:ciones|cion)$/, 'c'],
      [/mente$/, ''],
      [/(?:ization|isation)s?$/, 'iz'],
      [/ations?$/, 'at'],
      [/(?:ingly|edly)$/, ''],
      [/ing$/, ''],
      [/ed$/, ''],
    ],
    // Plurals.
    [
      [/ies$/, 'y'],
      [/ces$/, 'z'],
      [/([^aeiou])es$/, '$1'],
      [/([^s])s$/, '$1'],
    ],
    // Gender / final vowel (es: "herido"/"herida", en: "fire"/"fires").
    [[/[aeo]$/, '']],
  ];
  let w = word;
  for (const rules of steps) {
    for (const [re, rep] of rules) {
      if (!re.test(w)) continue;
      const out = w.replace(re, rep);
      if (out.length >= 3) w = out;
      break;
    }
  }
  return w;
}

/** Content tokens for ranking: normalized, stopwords removed, stemmed. */
export function tokenize(text: string): string[] {
  const out: string[] = [];
  for (const w of words(text)) {
    if (w.length < 2 || isStopword(w)) continue;
    out.push(stem(w));
  }
  return out;
}

/** Guess Spanish vs English from stopwords and orthography. */
export function detectLanguage(text: string, fallback: Lang = 'en'): Lang {
  return languageEvidence(text) ?? fallback;
}

/** The language the text positively shows (stopwords, ¿ ¡ ñ, accents), or null for "meeting point" and the like. */
export function languageEvidence(text: string): Lang | null {
  if (/[¿¡ñ]/i.test(text)) return 'es';
  let es = 0;
  let en = 0;
  for (const w of words(text)) {
    if (STOPWORDS_ES.has(w)) es++;
    if (STOPWORDS_EN.has(w)) en++;
  }
  if (/[áéíóú]/i.test(text)) es += 1;
  if (es === en) return null;
  return es > en ? 'es' : 'en';
}

// Distinctive question words and greetings, before the broader ES/EN stopwords ("de", "la",
// "como"…). Keep accents here: "è", "é" and "e" do not have the same meaning.
const CUES = new Map<string, ReplyLanguage>();
for (const [language, cues] of Object.entries({
  en: 'hello hi thanks thank who what where when which why how please tell can could does should is are explain',
  es: 'hola gracias quién qué dónde cuándo cómo porqué cuál puedo puedes dime explícame',
  de: 'hallo danke bitte tschüss guten wer wie wann warum wo welcher welche welches ist sind kann kannst ich ein eine der und nicht über für erkläre erzähl',
  fr: 'bonjour bonsoir salut merci qui quand où comment pourquoi quel quelle quels quelles est sont je suis peux vous du une avec dans pour explique moi',
  it: 'ciao grazie buongiorno arrivederci chi dove perché come quale quali cosa che cos è sono gli della nel puoi il più spiega raccontami',
  pt: 'olá oi obrigado obrigada tchau quem qual quais onde porquê você vocês não uma um eu são fazer faço pode água é foi em cidade também',
} satisfies Partial<Record<ReplyLanguage, string>>)) {
  for (const word of cues.split(' ')) CUES.set(word, language as ReplyLanguage);
}

function messageLanguage(text: string): ReplyLanguage | null {
  if (/[¿¡ñ]/i.test(text)) return 'es';
  for (const word of text.toLowerCase().normalize('NFC').match(WORD_RE) ?? []) {
    if (/[а-яё]/.test(word)) return 'ru';
    const language = CUES.get(word);
    if (language) return language;
  }
  return languageEvidence(text);
}

/** Ambiguous follow-ups inherit the last clear user language, never a model's previous translation. */
export function questionLanguage(question: string, history: Turn[], ui: Lang): ReplyLanguage {
  const current = messageLanguage(question);
  if (current) return current;
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].role !== 'user') continue;
    const earlier = messageLanguage(history[i].content);
    if (earlier) return earlier;
  }
  return ui;
}

// ---------------------------------------------------------------------------
// Search queries

// Courtesy words that would only add noise to a search ("hola, ¿cómo se cura…?").
const COURTESY = new Set(['hola', 'buenas', 'buenos', 'hey', 'hello', 'gracias', 'thanks', 'thank', 'please', 'porfa', 'favor']);

// Two-word terms that mean nothing apart ("first" alone was the broad fallback of "first aid for a burn").
const COMPOUNDS = new Set(['first aid', 'primeros auxilios']);

/** Keywords of a question in their original spelling (lowercase, accents kept); compounds stay whole. */
export function extractKeywords(question: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const raws = question.toLowerCase().match(WORD_RE) ?? [];
  for (let i = 0; i < raws.length; i++) {
    const raw = raws[i];
    const n = normalize(raw);
    const pair = i + 1 < raws.length ? `${n} ${normalize(raws[i + 1])}` : '';
    if (COMPOUNDS.has(pair)) {
      if (!seen.has(pair)) out.push(`${raw} ${raws[i + 1]}`);
      seen.add(pair);
      i++;
      continue;
    }
    if (n.length < 3 && !/^\d+$/.test(n)) continue;
    if (isStopword(n) || COURTESY.has(n) || seen.has(n)) continue;
    seen.add(n);
    out.push(raw);
  }
  return out;
}

/** A facet of a topic ("signs", "tratamiento"): no query or title on its own. */
function isFacet(keyword: string): boolean {
  const n = normalize(keyword);
  return FACET_PREFIXES.some((p) => n.startsWith(p));
}

/**
 * Full-text queries for the ZIM search engine, most specific first: all keywords,
 * then (short queries) the keywords without the last one or the one before it, or
 * (long ones) the longest few, then the single longest keyword as a broad fallback.
 * The engine wants every word, and one word the library doesn't have ("Michael
 * Jackson fallecimiento" in an English Wikipedia) would sink the whole query.
 */
export function buildSearchQueries(question: string, max = 4): string[] {
  const kw = extractKeywords(question);
  if (!kw.length) {
    const q = question.trim();
    return q ? [q] : [];
  }
  const queries: string[] = [kw.slice(0, 8).join(' ')];
  const byLength = [...kw].sort((a, b) => b.length - a.length);
  if (kw.length > 4) queries.push(byLength.slice(0, 3).join(' '));
  else if (kw.length > 1) {
    for (const drop of [kw.length - 1, kw.length - 2]) queries.push(kw.filter((_, i) => i !== drop).join(' '));
  }
  const broad = byLength.find((k) => !isFacet(k));
  if (kw.length > 1 && broad) queries.push(broad);
  // A query of facets alone ("signs") finds anything; the first one stays (the question may be only that).
  const [first, ...rest] = queries;
  return [...new Set([first, ...rest.filter((q) => q.split(' ').some((w) => !isFacet(w)))])].slice(0, max);
}

/**
 * A Spanish "-izar" / "-ificar" verb as its "-ción" noun ("potabilizo" → "potabilización"):
 * questions name the action, article titles the process.
 */
export function nominalize(word: string): string {
  const m = /^(.{3,}?)(iz|ific)(?:o|a|as|an|amos|ar|arl[aeo]s?|ando)$/.exec(word);
  return m ? `${m[1]}${m[2]}ación` : word;
}

// Survival topics whose best articles a question rarely names: [topic, action, titles to try].
const TOPIC_TITLES: [RegExp, RegExp, string[]][] = [
  [
    /\b(agua|water)\b/,
    /potabiliz|purific|desinfect|depur|potable|beber|bebible|filtr|hervir|drink|purif|disinfect|clean|treat|filter|boil/,
    ['Water purification', 'Portable water purification', 'Solar water disinfection', 'Potabilización del agua', 'Desinfección solar del agua'],
  ],
  [/\b(fire|fuego|hoguera|fogata|campfire)\b/, /start|make|light|build|wet|encend|hacer|prend|mojad|humed/, ['Fire making', 'Hacer fuego']],
  [/\b(signal|signals|señal|senal|señales|senales)\b/, /help|rescue|distress|ayuda|socorro|rescate/, ['Distress signal', 'SOS', 'Señal de socorro']],
];

/**
 * Article titles to look up by exact path, in two tiers: survival topics and runs of 2–3 topic
 * words first; compounds ("First aid") and, for a topic of one or two words, a single word only
 * when nothing better matched (the caller checks). Each second-tier entry lists alternatives, the
 * first found wins: the likely head first ("heavy bleeding" → "Bleeding", "quemadura leve" →
 * "Quemadura"; "detengo hemorragia" falls through to "Hemorragia"), singular before plural. Full-text ranking over a
 * whole Wikipedia buries the article named after the question ("burn" → surnames, "signs" → a
 * film, "start fire everything wet" → song lists); its exact title doesn't miss.
 */
export function buildTitleCandidates(question: string, max = 6): [string[], string[][]] {
  const norm = normalize(question);
  const topics = TOPIC_TITLES.filter(([topic, action]) => topic.test(norm) && action.test(norm)).flatMap(([, , titles]) => titles);
  const words = extractKeywords(question)
    .filter((k) => !isFacet(k))
    .map((k) => (k.includes(' ') ? k : nominalize(k)));
  const runs: string[] = [];
  for (const n of [3, 2]) for (let i = 0; i + n <= words.length; i++) runs.push(words.slice(i, i + n).join(' '));
  const compounds = words.filter((w) => w.includes(' '));
  const plain = words.filter((w) => !w.includes(' '));
  // The head of a two-word topic: last in English ("heavy bleeding"), first in Spanish ("quemadura leve").
  const heads = plain.length === 1 || (plain.length === 2 && !compounds.length) ? (detectLanguage(question) === 'es' ? plain : [...plain].reverse()) : [];
  // Singular first: "Burns" is a surname page, "Burn" the injury ("photosynthesis" stays whole).
  const single = topics.length ? [] : heads.flatMap((w) => (/[^siu]s$/.test(w) && w.length > 4 ? [w.slice(0, -1), w] : [w]));
  const title = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);
  const first = [...new Set([...topics, ...runs.map(title)])].slice(0, max);
  const second = [...compounds.map((c) => [c]), ...(single.length ? [single] : [])].map((alts) => alts.map(title));
  return [first, second.filter((alts) => !alts.some((t) => first.includes(t)))];
}

const FOLLOW_UP_START = new Set(['y', 'e', 'and', 'pero', 'but', 'entonces', 'so', 'tambien', 'also', 'ademas', 'besides']);
const ANAPHORA = new Set(['eso', 'esto', 'ello', 'it', 'that', 'this', 'them', 'they', 'those', 'these']);
// A pronoun after one of these, or ending the question, is an object pointing back ("Can I put ice
// on it?"), unlike the empty subject of "Is it safe to drink rain water?".
const OBJECT_PREPOSITIONS = new Set([
  'on', 'in', 'into', 'onto', 'with', 'for', 'about', 'from', 'under', 'over', 'near', 'without',
  'en', 'con', 'para', 'sobre', 'sin', 'por', 'de',
]);
// Facets of a topic that make no sense on their own: "¿cómo se trata?", "what are the symptoms?".
const FACET_PREFIXES = [
  'trat', 'cura', 'curar', 'sintom', 'caus', 'preven', 'evit', 'funcion', 'dura', 'tipo', 'riesg', 'peligr', 'grav', 'signific', 'diagnost',
  'origen', 'efect', 'dosis', 'mortal', 'contagi', 'ejempl', 'historia', 'ventaj', 'desventaj',
  'symptom', 'treat', 'cure', 'cause', 'prevent', 'avoid', 'work', 'risk', 'danger', 'type', 'effect', 'signs', 'diagnos', 'origin',
  'example', 'history', 'advantage', 'disadvantage',
];

/**
 * The topic a follow-up question leaves implicit ("¿y cómo se trata?" after asking
 * about hypothermia): keywords of the previous user turn when the new question opens
 * with a conjunction, only names facets of a topic, or points back ("eso", "it") with
 * at most one word of its own (two when the pronoun is an object: "Can I put ice on it?"). Empty when the question stands alone: English puts
 * "it" in most questions ("Is it safe to drink rain water?").
 */
export function followUpTopic(question: string, history: Turn[]): string[] {
  const prev = [...history].reverse().find((t) => t.role === 'user');
  if (!prev) return [];
  const own = extractKeywords(question);
  const ws = words(question);
  const ownTopic = own.filter((k) => !FACET_PREFIXES.some((p) => normalize(k).startsWith(p)));
  const pointsBack = ws.some((w) => ANAPHORA.has(w));
  const pointsBackAsObject = ws.some((w, i) => ANAPHORA.has(w) && (i === ws.length - 1 || OBJECT_PREPOSITIONS.has(ws[i - 1] ?? '')));
  const followUp =
    FOLLOW_UP_START.has(ws[0] ?? '') || ownTopic.length === 0 || (ownTopic.length <= (pointsBackAsObject ? 2 : 1) && pointsBack);
  if (!followUp) return [];
  const ownSet = new Set(own.map(normalize));
  return extractKeywords(prev.content)
    .filter((k) => !ownSet.has(normalize(k)))
    .slice(0, 4);
}

/**
 * Search queries for a question in a conversation: the implicit topic goes first, and
 * the question's own keywords are searched too in case the topic guess was wrong (the
 * engine wants every word, so a wrong topic would sink the merged queries).
 */
export function buildConversationQueries(question: string, history: Turn[], max = 4): string[] {
  const topic = followUpTopic(question, history);
  if (!topic.length) return buildSearchQueries(question, max);
  const merged = buildSearchQueries([...topic, ...extractKeywords(question)].join(' '), max);
  const own = extractKeywords(question).length ? buildSearchQueries(question, max) : [];
  return [...new Set([...merged.slice(0, max - 1), ...own.slice(0, 1), ...merged.slice(max - 1), ...own.slice(1)])].slice(0, max);
}

// ---------------------------------------------------------------------------
// Intent: chat or search

// Words that make up small talk: greetings, thanks, acknowledgements, farewells,
// "how are you", questions about the assistant itself, jokes and laughter.
const CHAT_WORDS = new Set(
  (
    'hola holi holaa buenas buenos dia dias tardes noches hey hi hello hiya saludos good morning afternoon evening night ' +
    'gracias muchas muchisimas mil thanks thank thx ty cheers lot favor please porfa plz ' +
    'ok okay okey vale genial perfecto perfect great cool nice bien guay entendido claro acuerdo estupendo excelente fantastico ' +
    'awesome fine sure yes si yep nope vaya wow guau ah oh eh uh vamos venga dale got it alright right ' +
    'adios chao chau bye goodbye hasta luego pronto manana see later vemos nos cuidate ' +
    'tal estas estoy va vas andas how are you doing going what up whats sup ' +
    'interesante increible curioso alucinante bonito precioso interesting amazing incredible wonderful lovely ' +
    'quien eres who llamas nombre name puedes can do hacer haces sabes ayudar ayudarme help capable funcionas work works yourself ti ' +
    'chiste chistes joke jokes cuentame tell gracioso funny ' +
    'jaja jajaja jajajaja jeje haha hahaha lol xd ' +
    'привет здравствуите здравствуи спасибо благодарю пока как дела ты кто что умеешь тебя меня зовут добрыи доброе день утро вечер номад nomad ' +
    'чем можешь мне помочь такои расскажи шутку анекдот и у да нет понятно отлично о себе ' +
    'hallo guten tag morgen abend danke tschuss wie geht dir es wer bist du heisst heißt kannst erzahl mir einen witz ' +
    'bonjour salut merci bonsoir ca va qui es tu comment vas vous etes pouvez faire peux raconte moi une blague ' +
    'ciao buongiorno grazie come stai chi sei cosa sai fare puoi raccontami una barzelletta ' +
    'ola oi obrigado obrigada tudo bem voce vai quem pode fazer conte uma piada'
  ).split(' '),
);

// Requests about the previous answer: rewrite it, don't look anything up. Long stems
// match as prefixes ("resúmelo", "simplify"); short or ambiguous words only whole, so
// one-word follow-ups such as "¿Y moretones?", "What about itching?" or "Listeria?" still search.
const META_PREFIXES = [
  'resum', 'simplif', 'sencill', 'facil', 'breve', 'aclar', 'explic', 'tradu', 'repit', 'repet', 'continu',
  'detall', 'ejempl', 'ingles', 'espanol', 'escribelo', 'cuentamelo',
  'summar', 'simpl', 'clarif', 'explain', 'translat', 'rephras', 'reword', 'rewrit', 'repeat', 'elaborat',
  'expand', 'detail', 'exampl', 'english', 'spanish', 'sentence', 'paragraph',
];
const META_WORDS = new Set(
  (
    'corto corta cortos cortas cortito largo larga largos largas sigue seguir siguiente otra otro vez ' +
    'lista listas punto puntos tabla tablas frase frases palabra palabras parrafo parrafos menos ' +
    'dame ponlo ponerlo hazlo dimelo ' +
    'short shorter shorten long longer brief briefly again list lists bullet bullets bulleted table tables ' +
    'easier more less word words give make put write ' +
    'а короче покороче подробнее еще раз проще попроще объясни повтори продолжи переведи резюмируи пожалуиста скажи кратко коротко дальше другими словами ' +
    'bitte kurzer einfacher noch mal encore plus court resume ' +
    'ripeti piu breve continua repita mais curto resuma'
  ).split(' '),
);

export type Intent = 'chat' | 'search';

/**
 * Cheap, deterministic guess of whether a message needs the library: small talk and
 * requests about the previous answer ("resúmelo", "más simple") don't. Everything
 * else is treated as a question worth searching for.
 */
export function guessIntent(message: string, history: Turn[] = []): Intent {
  const ws = words(message);
  if (!ws.length) return 'chat';
  if (ws.length > 12) return 'search';
  const hasHistory = history.some((t) => t.role === 'assistant');
  const content = ws.filter((w) => !isStopword(w));
  const chatty = (w: string) =>
    CHAT_WORDS.has(w) || /^(?:ja|je|ha){2,}h?$/.test(w) || (hasHistory && (META_WORDS.has(w) || META_PREFIXES.some((p) => w.startsWith(p))));
  return content.every(chatty) ? 'chat' : 'search';
}

// ---------------------------------------------------------------------------
// Relevance

/**
 * Drops ranked chunks that share too few terms with the question: a library
 * without the topic still returns articles that mention one of its words. A chunk
 * needs 1 of 1–2 question terms, half (at least 2) of 3–8, 40 % of longer questions.
 * (Two of five used to pass: "aceite" + "mano" pulled an article on poison ivy into a burn answer.)
 * With 4+ terms a chunk whose title shares none of them needs one term more. With several texts (the
 * question and a model's query in another language) a chunk passes if it is relevant to any of them.
 */
/** Stems of one word in two forms ("quemad" from quemado, "quemadur" from quemadura). */
const sameRoot = (a: string, b: string) => a === b || (Math.min(a.length, b.length) >= 4 && (a.startsWith(b) || b.startsWith(a)));

export function relevantChunks<T extends Chunk>(question: string | string[], ranked: Scored<T>[]): Scored<T>[] {
  const texts = (Array.isArray(question) ? question : [question]).map((t) => [...new Set(tokenize(t))]).filter((q) => q.length);
  if (!texts.length) return ranked;
  return ranked.filter(({ item }) => {
    const title = new Set(tokenize(item.title));
    const have = new Set([...title, ...tokenize(item.text)]);
    return texts.some((q) => {
      let need = q.length <= 2 ? 1 : Math.max(2, Math.ceil(q.length * (q.length <= 8 ? 0.5 : 0.4)));
      // An article whose title shares nothing with 4+ terms needs one more: the router's "quemadura aceite
      // hirviendo tratamiento" matched "Dermatitis de contacto por urushiol" on two words of its text.
      if (q.length >= 4 && !q.some((t) => [...title].some((x) => sameRoot(t, x)))) need = Math.min(q.length, need + 1);
      return q.filter((t) => have.has(t)).length >= need;
    });
  });
}

export type RetrievalPlan = {
  /** Keyword queries for the search engines. */
  queries: string[];
  /** What chunks are ranked against. */
  rankText: string;
  /** Texts a chunk must be relevant to (any of them). */
  relevanceTexts: string[];
};

/**
 * Which words drive a retrieval. A model's query (tool call / Apple's router) replaces the question's
 * only when it is positively in the question's language, or is a short one with no evidence either way
 * ("meeting point" for "¿Dónde quedamos…?"); in that unknown case the question's own words are searched too and are what
 * chunks are ranked against (the query only widens the search), since the query may be in another language than the library text. Positive evidence of
 * another language ("purificación de agua" for an English question) drops the query.
 */
export function planRetrieval(question: string, history: Turn[], lang: Lang, modelQuery?: string): RetrievalPlan {
  const own = [...followUpTopic(question, history), question].join(' ');
  const q = modelQuery?.trim();
  const evidence = q ? languageEvidence(q) : null;
  if (!q || (evidence && evidence !== lang)) {
    return { queries: buildConversationQueries(question, history), rankText: own, relevanceTexts: [own] };
  }
  if (evidence === lang) return { queries: buildSearchQueries(q), rankText: q, relevanceTexts: [q] };
  const queries = [...new Set([...buildSearchQueries(q), ...buildConversationQueries(question, history)])].slice(0, 6);
  return { queries, rankText: own, relevanceTexts: [q, own] };
}

/** A name already written in Latin letters inside a Cyrillic question is a better search key
 * than a model's guess at its translation. Keep it verbatim and skip that pass. */
export function literalTopic(question: string): string | undefined {
  if (!/[а-яё]/i.test(question)) return;
  const name = question.match(/[A-Z][a-zA-Z'-]{2,}/g)?.join(' ');
  if (name && extractKeywords(name).length) return name;
}

/** Translate the question, not a guessed answer. Asking tiny models for keywords alone can turn
 * "where was X born?" into the name of a guessed city rather than a search for X. */
export function keywordPrompt(question: string, history: Turn[], lang: Lang) {
  const target = lang === 'es' ? 'Spanish' : 'English';
  const quoted = `«${question}»`;
  const prompt = history.length ? buildRouterPrompt(quoted, history) : quoted;
  return {
    system: `Translate the ${history.length ? 'latest question, including its subject' : 'text'} into ${target}. Output only the translation, not an answer. Translate proper names into standard ${target} spellings.`,
    content: `${prompt}\n\n${target} translation:`,
  };
}

/** The title of a PDF source with archive.org-style ids dropped ("dead falls snares b00harduoft" → "dead falls snares"). */
export function readableDocTitle(title: string, archiveTitle: string): string {
  const isId = (w: string) => /^\d{5,}$/.test(w) || (/\d/.test(w) && /\p{L}/u.test(w) && w.length >= 7);
  const kept = title.trim().split(/\s+/);
  while (kept.length && isId(kept[kept.length - 1])) kept.pop();
  const t = kept.join(' ');
  if ((t.match(/\p{L}/gu)?.length ?? 0) >= 4) return t;
  // Nothing readable left ("173165"): say which collection it comes from.
  return archiveTitle && archiveTitle !== title ? `${archiveTitle} · ${title}` : title;
}

/** Answers that say the library had nothing ("No lo he encontrado en tu biblioteca"). */
const NOT_FOUND_RE = /no (?:lo )?he encontrado|couldn['’]?t find|could not find|did not find|didn['’]?t find|не (?:наш[её]л|нашла|нашлось|удалось найти|найдено)|keine antwort gefunden|n['’]ai (?:pas|rien) trouvé|non ho trovato|não encontrei/i;

/**
 * The answer when the library has nothing on a question: never one from the model's memory. Small
 * models invent with confidence (Qwen 0.8B called bleach "a sea salt solution" unfit for water),
 * and in an emergency a wrong answer is worse than none.
 */
export const NOT_FOUND_ANSWER: Record<ReplyLanguage, string> = {
  es: 'No lo he encontrado en tu biblioteca. Para no darte información que podría ser incorrecta, no respondo de memoria. Prueba con otras palabras o descarga guías sobre el tema en Biblioteca.',
  en: "I couldn't find this in your library. So as not to give you information that could be wrong, I don't answer from memory. Try other words, or download guides on the topic from the Library.",
  de: 'Ich habe in deiner Bibliothek keine Antwort gefunden. Ich möchte nicht raten. Versuche es mit anderen Suchbegriffen oder lade weitere Bücher herunter.',
  fr: "Je n’ai pas trouvé de réponse dans votre bibliothèque. Je préfère ne pas deviner. Essayez d’autres mots ou téléchargez des guides sur le sujet.",
  it: 'Non ho trovato una risposta nella tua biblioteca. Per evitare errori, non rispondo a memoria. Prova con altre parole o scarica altre guide.',
  pt: 'Não encontrei uma resposta na sua biblioteca. Para evitar erros, não respondo de memória. Tente outras palavras ou baixe mais guias sobre o assunto.',
  ru: 'Я не нашёл ответа в вашей библиотеке. Чтобы не ввести вас в заблуждение, не буду отвечать по памяти. Попробуйте переформулировать вопрос или скачать материалы по теме.',
};

// Ask for the same opening sentence we recognize while streaming and before a cited answer.
const notFoundLine = (lang: ReplyLanguage) => NOT_FOUND_ANSWER[lang].split('.')[0];
const plainLine = (line: string) => normalize(line).replace(/['’]/g, '');
const notFoundLines = new Set(Object.values(NOT_FOUND_ANSWER).map((s) => plainLine(s.split('.')[0])));

/** The same when there is no library at all to look in (with "Use my library" on): a question gets no answer from memory. */
export const NO_LIBRARY_ANSWER: Record<ReplyLanguage, string> = {
  es: 'Aún no tienes guías ni artículos en tu biblioteca, así que no puedo comprobarlo. Para no darte información que podría ser incorrecta, no respondo de memoria. Descarga guías en Biblioteca, o desactiva «Usar mi biblioteca» para hablar solo con el modelo.',
  en: "Your library has no guides or articles yet, so I can't check this. So as not to give you information that could be wrong, I don't answer from memory. Download guides from the Library, or turn off \"Use my library\" to talk to the model alone.",
  de: 'Deine Bibliothek ist noch leer. Lade Bücher herunter oder schalte die Bibliothekssuche aus, um direkt mit dem Modell zu chatten.',
  fr: 'Votre bibliothèque est vide. Téléchargez des guides ou désactivez la recherche dans la bibliothèque pour discuter directement avec le modèle.',
  it: 'La tua biblioteca è vuota. Scarica delle guide o disattiva la ricerca nella biblioteca per parlare direttamente con il modello.',
  pt: 'Sua biblioteca está vazia. Baixe guias ou desative a busca na biblioteca para conversar diretamente com o modelo.',
  ru: 'Ваша библиотека пока пуста. Скачайте материалы или отключите поиск по библиотеке, чтобы общаться с моделью напрямую.',
};

/**
 * The answer to a question that isn't a vital one while no model is ready: the guide's vital cards are answered
 * without one (chats.ts), everything else needs a model, recommended in the banner over the composer.
 */
export const NO_MODEL_ANSWER: Record<ReplyLanguage, string> = {
  es: 'Para responder a esto necesito un modelo de IA en tu dispositivo, y ahora mismo no hay ninguno listo. Sin modelo solo respondo a las emergencias vitales, con las fichas de la guía de emergencias, y a las preguntas del mapa (farmacias, rutas, dónde estás). Descarga el modelo recomendado en el aviso de abajo; después funciona sin conexión.',
  en: "To answer this I need an AI model on your device, and none is ready right now. Without a model I only answer vital emergencies, with the emergency guide's cards, and map questions (pharmacies, routes, where you are). Download the recommended model from the notice below; after that it works offline.",
  de: 'Für diese Antwort brauche ich ein Modell auf deinem Gerät. Lade unten ein Modell herunter, um es offline zu nutzen.',
  fr: 'Pour répondre, j’ai besoin d’un modèle sur votre appareil. Téléchargez-en un ci-dessous pour l’utiliser hors connexion.',
  it: 'Per rispondere ho bisogno di un modello sul dispositivo. Scaricane uno qui sotto per usarlo offline.',
  pt: 'Para responder, preciso de um modelo no seu dispositivo. Baixe um modelo abaixo para usá-lo sem conexão.',
  ru: 'Чтобы ответить на этот вопрос, мне нужна модель на устройстве. Скачайте её с помощью кнопки ниже. После этого она будет работать без интернета.',
};

/**
 * An answer that opens by saying the library had nothing and cites no source becomes
 * the fixed not-found answer: whatever follows would come from memory (a model without a library to
search says so too, then invents). Applied while it streams too,
 * so the invented part never shows; an answer that goes on to cite a source is kept whole.
 */
export function guardNotFound(answer: string, lang: ReplyLanguage): string {
  // "No lo he encontrado en tu biblioteca." on its own and then an answer from the sources (Apple FM
  // did it): the opening contradicts the rest, so it goes.
  if (citedNumbers(answer).length) {
    const line = answer.match(/^\s*([^\n.!]+)[.!]?\s*\n+/);
    return line && notFoundLines.has(plainLine(line[1].trim())) ? answer.slice(line[0].length) : answer;
  }
  const lead = answer.trimStart().slice(0, 200);
  const end = lead.search(/[.!?\n]/);
  return NOT_FOUND_RE.test(end >= 0 ? lead.slice(0, end + 1) : lead) ? NOT_FOUND_ANSWER[lang] : answer;
}

/**
 * The sources to attach to an answer: the ones it cites; if it cites none, nothing when it says it
 * found nothing (the retrieved sources are unrelated), else the top 3 (the first are the best ranked).
 */
export function sourcesToShow<S extends { n: number }>(answer: string, sources: S[]): S[] {
  const cited = new Set(citedNumbers(answer));
  const used = sources.filter((s) => cited.has(s.n));
  if (used.length) return used;
  return NOT_FOUND_RE.test(answer) ? [] : sources.slice(0, 3);
}

// ---------------------------------------------------------------------------
// Chunking

export type Chunk = {
  /** Source key, e.g. `${itemId}\u0000${path}`. */
  sourceKey: string;
  title: string;
  text: string;
  /** Position of the chunk within its article (0 = lead). */
  index: number;
  /** Rank of the article in the search engine's results (0 = best), if known. */
  hitRank?: number;
  /** The article is named after the question (found by its exact title). */
  named?: boolean;
};

/**
 * Split into sentences, keeping the terminator. A terminator only ends a sentence
 * when followed by whitespace or the end ("0.5 mg", "39.5 °C" stay intact), and
 * Spanish opening marks (¿ ¡) are kept.
 */
export function splitSentences(text: string): string[] {
  const parts = text.match(/[^\n]+?(?:[.!?…]+(?=\s|$)|\n+|$)/g) ?? [];
  return parts.map((s) => s.trim()).filter(Boolean);
}

/**
 * Split article text into ~`size`-char chunks on paragraph/sentence boundaries,
 * with `overlap` chars of trailing context repeated at the start of the next one.
 */
export function chunkText(text: string, size = 700, overlap = 120): string[] {
  const clean = text.replace(/\r/g, '').replace(/[ \t]+/g, ' ').trim();
  if (!clean) return [];
  if (clean.length <= size) return [clean];

  const sentences: string[] = [];
  for (const para of clean.split(/\n{2,}|\n/)) {
    for (const s of splitSentences(para)) {
      if (s.length <= size) sentences.push(s);
      else for (let i = 0; i < s.length; i += size - overlap) sentences.push(s.slice(i, i + size));
    }
  }

  const chunks: string[] = [];
  let current: string[] = [];
  let len = 0;
  let fresh = 0; // sentences added since the last chunk was emitted
  for (const s of sentences) {
    if (len + s.length + 1 > size && fresh) {
      chunks.push(current.join(' '));
      // Carry trailing sentences as overlap.
      const carry: string[] = [];
      let carryLen = 0;
      for (let i = current.length - 1; i >= 0 && carryLen + current[i].length <= overlap; i--) {
        carry.unshift(current[i]);
        carryLen += current[i].length + 1;
      }
      // Drop the overlap if it would push the next chunk over the size.
      current = carryLen + s.length + 1 <= size ? carry : [];
      len = current.length ? carryLen : 0;
      fresh = 0;
    }
    current.push(s);
    len += s.length + 1;
    fresh++;
  }
  if (fresh) chunks.push(current.join(' '));
  return chunks;
}

// ---------------------------------------------------------------------------
// BM25

export type Scored<T> = { item: T; score: number };

export class BM25<T> {
  private docs: { item: T; tf: Map<string, number>; len: number }[] = [];
  private df = new Map<string, number>();
  private totalLen = 0;
  private readonly k1: number;
  private readonly b: number;

  constructor(k1 = 1.2, b = 0.75) {
    this.k1 = k1;
    this.b = b;
  }

  add(item: T, tokens: string[]) {
    const tf = new Map<string, number>();
    for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1);
    for (const t of tf.keys()) this.df.set(t, (this.df.get(t) ?? 0) + 1);
    this.docs.push({ item, tf, len: tokens.length });
    this.totalLen += tokens.length;
  }

  get size() {
    return this.docs.length;
  }

  idf(term: string): number {
    const n = this.docs.length;
    const df = this.df.get(term) ?? 0;
    return Math.log(1 + (n - df + 0.5) / (df + 0.5));
  }

  /** Scores for every document with score > 0, best first. */
  search(queryTokens: string[], limit = Infinity): Scored<T>[] {
    if (!this.docs.length) return [];
    const avgdl = this.totalLen / this.docs.length || 1;
    const terms = [...new Set(queryTokens)];
    const idfs = terms.map((t) => this.idf(t));
    const out: Scored<T>[] = [];
    for (const d of this.docs) {
      let score = 0;
      for (let i = 0; i < terms.length; i++) {
        const f = d.tf.get(terms[i]);
        if (!f) continue;
        score += (idfs[i] * (f * (this.k1 + 1))) / (f + this.k1 * (1 - this.b + (this.b * d.len) / avgdl));
      }
      if (score > 0) out.push({ item: d.item, score });
    }
    out.sort((a, b) => b.score - a.score);
    return out.slice(0, limit);
  }
}

/**
 * Rank chunks against a question. The article title is indexed with the chunk
 * (so the lead of "Water purification" matches "purify water"), and earlier
 * chunks get a small boost because article leads summarise the topic.
 */
export function rankChunks(question: string, chunks: Chunk[], limit = 12): Scored<Chunk>[] {
  const index = new BM25<Chunk>();
  for (const c of chunks) index.add(c, [...tokenize(c.title), ...tokenize(c.text)]);
  const q = tokenize(question);
  const qSet = new Set(q);
  const titleMatch = new Map<string, number>();
  const titleBoost = (title: string) => {
    let v = titleMatch.get(title);
    if (v === undefined) {
      const t = tokenize(title);
      // Share of the title's terms the question mentions ("Fotosíntesis" for "explain photosynthesis").
      v = t.length ? t.filter((x) => qSet.has(x)).length / t.length : 0;
      titleMatch.set(title, v);
    }
    return v;
  };
  return index
    .search(q)
    .map((s) => {
      const c = s.item;
      const lead = 1 + 0.15 / (1 + c.index);
      const title = 1 + 0.8 * titleBoost(c.title);
      const engine = c.hitRank === undefined ? 1 : 1 + 0.3 / (1 + c.hitRank);
      // An article named after the question beats one that only repeats its words ("Wet blanket").
      const named = c.named ? 2.5 : 1;
      return { item: c, score: s.score * lead * title * engine * named };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

/**
 * The language an archive's text is in, from its item's language ("es", "spa", "en", "eng", "es-MX"):
 * null for several or unknown ones ("mul"), which are searched with the question's own words.
 */
export function archiveLanguage(language: string | null | undefined): Lang | null {
  const l = (language ?? '').toLowerCase();
  if (/^(es|spa)\b/.test(l)) return 'es';
  if (/^(en|eng)\b/.test(l)) return 'en';
  return null;
}

/**
 * One ranking from several (the question's language, and English archives ranked against the English
 * query): BM25 scores of different queries don't compare, so each list is scaled to its best chunk, and
 * what scores under `floor` of it goes. Few and strong: with up to 16 chunks (8.5 sources an answer)
 * Qwen3.5 4B garbled more of them into harmful advice (9 of 50 answers, blind) than with 8 over 0.4 of the
 * best (5 of 50, and better answers: 1.78 of 3 against 1.66).
 */
export function mergeRanked<T>(lists: Scored<T>[][], limit = 8, floor = 0.4): Scored<T>[] {
  return lists
    .flatMap((list) => {
      const top = list[0]?.score ?? 0;
      return top > 0 ? list.map((x) => ({ item: x.item, score: x.score / top })).filter((x) => x.score >= floor) : [];
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

// ---------------------------------------------------------------------------
// Context packing

/** `page`: the page of a PDF document the passages come from (1-based). */
export type SourceRef = { itemId: string; path: string; title: string; page?: number };

export type PackedSource = SourceRef & { n: number; passages: string[] };

export type PackedContext = {
  sources: PackedSource[];
  /** Number of characters used by passages. */
  used: number;
};

/**
 * Greedily take the best chunks until `budgetChars` is spent, at most
 * `maxPerSource` passages per article. Sources are numbered 1..n in order of
 * their best chunk, passages kept in article order.
 */
export function packContext(
  ranked: Scored<Chunk>[],
  resolve: (sourceKey: string) => SourceRef | undefined,
  budgetChars: number,
  maxPerSource = 3,
): PackedContext {
  const bySource = new Map<string, { ref: SourceRef; chunks: Chunk[] }>();
  const order: string[] = [];
  let used = 0;
  for (const { item } of ranked) {
    const ref = resolve(item.sourceKey);
    if (!ref) continue;
    const cost = item.text.length + 2;
    if (used + cost > budgetChars) continue;
    let entry = bySource.get(item.sourceKey);
    if (!entry) {
      // A new source also costs its header line.
      const header = ref.title.length + 8;
      if (used + cost + header > budgetChars) continue;
      used += header;
      entry = { ref, chunks: [] };
      bySource.set(item.sourceKey, entry);
      order.push(item.sourceKey);
    }
    if (entry.chunks.length >= maxPerSource) continue;
    if (entry.chunks.some((c) => c.index === item.index)) continue;
    entry.chunks.push(item);
    used += cost;
  }
  const sources = order.map((key, i) => {
    const { ref, chunks } = bySource.get(key)!;
    return { ...ref, n: i + 1, passages: chunks.sort((a, b) => a.index - b.index).map((c) => c.text) };
  });
  return { sources, used };
}

/** Rough token estimate for budget math. Cyrillic takes more tokens than the same number of Latin letters. */
export function estimateTokens(text: string): number {
  const cyrillic = text.match(/[а-яё]/gi)?.length ?? 0;
  return Math.ceil((text.length + cyrillic) / 3.6);
}

export function tokensToChars(tokens: number): number {
  return Math.floor(tokens * 3.4);
}

// ---------------------------------------------------------------------------
// Prompt

// Repeat the language instruction after retrieved excerpts: small models tend to copy the source language.
const REPLY_RULE: Record<ReplyLanguage, string> = {
  es: 'Answer only in Spanish. Responde solo en español.',
  en: 'Answer only in English.',
  de: 'Answer only in German. Antworte nur auf Deutsch.',
  fr: 'Answer only in French. Réponds uniquement en français.',
  it: 'Answer only in Italian. Rispondi solo in italiano.',
  pt: 'Answer only in Portuguese, not English. Responda em português.',
  ru: 'Answer only in Russian. Отвечай только на русском языке.',
};

/** A different output language needs a last-turn reminder. Never store it or search for its words. */
export function replyTurn(question: string, input: ReplyLanguage, reply: ReplyLanguage): string {
  return input === reply ? question : `${question}\n\n${REPLY_RULE[reply]}`;
}

const INTRO: Record<Lang, string> = {
  es: 'Eres Nomad, un asistente que funciona sin conexión dentro de la app Nomad Pocket.',
  en: 'You are Nomad, an assistant that runs offline inside the Nomad Pocket app.',
};

const STYLE: Record<Lang, string> = {
  es: 'Responde siempre en español, de forma clara, práctica y breve. Usa Markdown sencillo (negritas, listas) cuando ayude.',
  en: 'Always answer in English, clearly, practically and concisely. Use simple Markdown (bold, lists) when it helps.',
};

// In plain chat tiny models follow a short role in the target language more reliably than translating it.
const CHAT: Record<ReplyLanguage, string> = {
  es: [
    INTRO.es,
    // "Saluda" alone made Apple Intelligence open every answer with "Hola, ¿qué tal? Muchas gracias por la pregunta".
    'Conversa de forma natural y cercana: si te saludan, te dan las gracias o quieren charlar, responde con naturalidad, cuenta chistes y habla de ti. Cuando te pregunten algo, ve directo a la respuesta, sin saludar ni agradecer la pregunta.',
    'En la charla contesta con una o dos frases, sin listas, y no inventes datos sobre ti ni sobre la app.',
    STYLE.es,
  ].join(' '),
  en: [
    INTRO.en,
    'Talk naturally and warmly: when greeted, thanked or chatted with, reply naturally, tell jokes and talk about yourself. When asked something, go straight to the answer, without greeting or thanking for the question.',
    "In small talk reply in one or two sentences, without lists, and don't make up facts about yourself or the app.",
    STYLE.en,
  ].join(' '),
  de: 'Du bist Nomad, der Offline-Assistent in der App Nomad Pocket. Antworte immer auf Deutsch. Beantworte Fragen direkt, kurz und präzise. Reagiere auf Grüße oder Dank mit einem Satz. Erfinde keine Funktionen der App.',
  fr: 'Tu es Nomad, l’assistant hors ligne de l’application Nomad Pocket. Réponds toujours en français. Va droit au but et réponds avec précision. Une phrase suffit pour une salutation ou un merci. N’invente pas de fonctionnalités.',
  it: 'Sei Nomad, l’assistente offline dell’app Nomad Pocket. Rispondi sempre in italiano. Dai risposte dirette, brevi e precise. Per i saluti e i ringraziamenti basta una frase. Non inventare funzioni dell’app.',
  pt: 'Você é o Nomad, assistente do aplicativo Nomad Pocket. Você funciona sem internet. Responda sempre em português. Dê respostas curtas, diretas e precisas. Para saudações ou agradecimentos, use uma frase. Não invente funções do aplicativo.',
  ru: 'Ты — Nomad, локальный помощник в приложении Nomad Pocket. Работаешь без интернета. Всегда отвечай по-русски. На вопрос сразу дай короткий и точный ответ. На приветствие или благодарность ответь одной фразой. Не перечисляй свои возможности, если об этом не спрашивают.',
};

// Spelling out the small talk makes models chattier, and then they stop calling the
// tool (Gemma 4 searched 4 of 10 questions with it, 9 of 10 without): tools mode
// keeps the tone short.
const TOOLS_TONE: Record<Lang, string> = {
  es: 'Conversa de forma natural y cercana; cuando te pregunten algo, ve directo a la respuesta, sin saludar ni agradecer la pregunta.',
  en: 'Talk naturally and warmly; when asked something, go straight to the answer, without greeting or thanking for the question.',
};

/** What the assistant can lean on, so "what can you do?" gets a true answer. */
const LIBRARY_NOTE: Record<ReplyLanguage, string> = {
  es: 'El usuario tiene en este dispositivo una biblioteca sin conexión (Wikipedia, medicina, supervivencia, bricolaje y más) en la que buscas cuando hace falta información.',
  en: "The user has an offline library on this device (Wikipedia, medicine, survival, DIY and more) that you search when information is needed.",
  de: 'Du kannst die Offline-Bibliothek auf diesem Gerät durchsuchen.',
  fr: 'Tu peux rechercher des informations dans la bibliothèque hors ligne sur cet appareil.',
  it: 'Puoi cercare informazioni nella biblioteca offline su questo dispositivo.',
  pt: 'Você pode buscar informações na biblioteca offline deste dispositivo.',
  ru: 'Ты можешь искать информацию в офлайн-библиотеке пользователя на этом устройстве.',
};

const RAG_RULES: Record<Lang, string> = {
  es: [
    'Cuando el mensaje del usuario traiga fragmentos numerados de su biblioteca, básate en ellos y cita la fuente de cada dato con su número entre corchetes, por ejemplo [1] o [2].',
    'No inventes citas ni números de fuente que no existan.',
    'Si los fragmentos no contienen la respuesta, di solo «No lo he encontrado en tu biblioteca» y no respondas de memoria: podrías dar información incorrecta.',
  ].join(' '),
  en: [
    "When the user's message comes with numbered excerpts from their library, base your answer on them and cite the source of each fact with its number in square brackets, e.g. [1] or [2].",
    'Never invent citations or source numbers that do not exist.',
  ].join(' '),
};

// Tuned with llama.cpp on Qwen3.5 0.8B/2B/4B and Gemma 4 E2B: 32–34 of 36 right on a
// chat/search bench with guessIntent first. Naming the follow-up case, the "don't
// search" list and "search even if you know" each fixed misses; the rest are mostly
// harmless extra searches on small talk (0.8B) or famous facts answered from memory.
const TOOL_RULES: Record<Lang, string> = {
  es: [
    'El usuario tiene una biblioteca sin conexión (Wikipedia, medicina, supervivencia, bricolaje y más, y su plan familiar: puntos de encuentro, contactos, salud de cada persona y notas de casa) donde puedes buscar con la herramienta search_library.',
    'Busca siempre que el usuario pida información nueva: hechos, personas, lugares, historia, ciencia, salud, técnicas o cómo hacer algo, también en preguntas de seguimiento como "¿y cómo se trata?" (busca el tema completo).',
    'Busca aunque creas saber la respuesta: la biblioteca es la fuente fiable.',
    'No busques para saludos, agradecimientos, chistes, charla o peticiones sobre tu respuesta anterior (resumir, aclarar, simplificar, traducir): responde directamente.',
    'Cuando busques, básate en los resultados y cita cada dato con su número entre corchetes, por ejemplo [1]. No inventes citas.',
    'Si los resultados no responden, di solo «No lo he encontrado en tu biblioteca»: no respondas de memoria.',
  ].join(' '),
  en: [
    "The user has an offline library (Wikipedia, medicine, survival, DIY and more, plus their family plan: meeting points, contacts, each person's health and home notes) that you can search with the search_library tool.",
    'Search whenever the user asks for new information: facts, people, places, history, science, health, techniques or how to do something, also in follow-up questions like "and how is it treated?" (search the full topic).',
    'Search even if you think you know the answer: the library is the trusted source.',
    "Don't search for greetings, thanks, jokes, small talk or requests about your previous answer (summarize, clarify, simplify, translate): reply directly.",
    'When you search, base your answer on the results and cite each fact with its number in square brackets, e.g. [1]. Never invent citations.',
  ].join(' '),
};

export const SEARCH_TOOL_NAME = 'search_library';

/** OpenAI-style function definition of the library search, for chat templates with tools. */
export function searchToolSpec(lang: Lang) {
  const t =
    lang === 'es'
      ? {
          d: 'Busca en la biblioteca sin conexión del usuario (Wikipedia, medicina, supervivencia…) y devuelve fragmentos numerados de artículos.',
          q: 'Palabras clave del tema, completas aunque la pregunta dependa de la conversación (ej. "tratamiento hipotermia").',
          en: 'Las mismas palabras clave en inglés: muchas guías están en inglés (ej. "hypothermia treatment").',
        }
      : {
          d: "Searches the user's offline library (Wikipedia, medicine, survival…) and returns numbered article excerpts.",
          q: 'Keywords for the topic, self-contained even when the question depends on the conversation (e.g. "hypothermia treatment").',
        };
  return {
    type: 'function',
    function: {
      name: SEARCH_TOOL_NAME,
      description: t.d,
      // Spanish questions also get an English query: the best survival guides are English, and Spanish
      // words never matched them (0 of 50 answers used one; Qwen3.5 4B filled query_en in 150 of 150 calls).
      parameters:
        'en' in t
          ? {
              type: 'object',
              properties: { query: { type: 'string', description: t.q }, query_en: { type: 'string', description: t.en } },
              required: ['query', 'query_en'],
            }
          : { type: 'object', properties: { query: { type: 'string', description: t.q } }, required: ['query'] },
    },
  };
}

/**
 * The search query in a tool call's JSON arguments. Models sometimes send a bare string,
 * or name the argument differently ({"keywords": "…"}): its only string value is used.
 */
export function parseToolQuery(args: string | undefined): string {
  if (!args) return '';
  try {
    const v: unknown = JSON.parse(args);
    if (typeof v === 'string') return v.trim();
    if (v && typeof v === 'object') {
      if (typeof (v as { query?: unknown }).query === 'string') return (v as { query: string }).query.trim();
      const strings = Object.values(v).filter((x): x is string => typeof x === 'string');
      if (strings.length === 1) return strings[0].trim();
    }
  } catch {
    // not JSON: use as is
  }
  return args.trim();
}

/** A tool call's search: the query in the question's language and, for Spanish questions, an English one. */
export type ToolQuery = { query: string; queryEn?: string };

/** `parseToolQuery` plus the English query (`query_en`) when the model wrote one. */
export function parseToolArgs(args: string | undefined): ToolQuery {
  const query = parseToolQuery(args);
  try {
    const v: unknown = args ? JSON.parse(args) : null;
    const en = v && typeof v === 'object' ? (v as { query_en?: unknown }).query_en : undefined;
    if (typeof en === 'string' && en.trim()) return { query, queryEn: en.trim() };
  } catch {
    // not JSON: the query alone
  }
  return { query };
}

// End in the target language, especially when both the question and the excerpts are in English.
const FROM_SOURCES: Record<ReplyLanguage, string> = {
  en: 'Answer in English in your own words using only these sources. Cite each fact with its number in square brackets, e.g. [1].',
  es: 'Answer only in Spanish. Responde en español con tus palabras. Cita cada dato con su número, por ejemplo [1].',
  de: 'Answer only in German. Cite facts inline [n]. Antworte auf Deutsch.',
  fr: 'Answer only in French. Cite facts inline [n]. Réponds en français.',
  it: 'Answer only in Italian. Cite facts inline [n]. Rispondi in italiano.',
  pt: 'Answer only in Portuguese. Cite facts inline [n]. Responda em português.',
  ru: 'Answer only in Russian. Cite the source by number [n]. Ответь по-русски.',
};

/** The tool result handed back to the model: numbered sources, or what to do without them. */
export function buildToolResult(sources: PackedSource[], lang: ReplyLanguage): string {
  if (!sources.length) return noResults(lang);
  return `${formatSources(sources)}\n\n${FROM_SOURCES[lang]}`;
}

function noResults(lang: ReplyLanguage) {
  return lang === 'es'
    ? 'Sin resultados: la biblioteca no tiene artículos sobre esto. Di solo «No lo he encontrado en tu biblioteca»: no respondas de memoria.'
    : `No results: the library has no articles about this. Say only "${notFoundLine(lang)}": don't answer from memory.`;
}

// Apple's on-device model rarely calls tools on its own (7–11 of 14 on the bench,
// worse with Spanish instructions), but classifies well with guided generation once
// guessIntent has filtered out small talk (all questions right, 8 of 10 chatty
// messages the heuristic missed): it decides search/chat in a short structured pass
// (~0.7 s) instead, and writes a better query. English instructions work best.
export const ROUTER_INSTRUCTIONS = [
  "You route messages for an offline assistant. The assistant can search the user's offline library (Wikipedia, medicine, survival, DIY) and their family emergency plan (meeting points, contacts, each person's medication and allergies, home notes) before answering.",
  'Set search to true only when the latest message asks for information the assistant should look up: facts, people, places, history, science, health, techniques, how to do something, or something about the family plan. Follow-up questions about a topic ("¿y cómo se trata?", "¿y en niños?") also need a search.',
  'Set search to false for everything else: greetings, how are you, thanks, okay/great, goodbye, jokes, small talk, questions about the assistant itself, and requests to rephrase, simplify, shorten, summarize, translate or continue the previous answer.',
  // With Spanish examples only, Apple's model wrote "purificación de agua" for an English question,
  // and an English library had nothing for it.
  'Write the query in the same language as the latest message, never translated.',
  '',
  'Examples:',
  '"hola" → false',
  '"thanks!" → false',
  '"¿quién eres?" → false',
  '"tell me a joke" → false',
  '"explícamelo más fácil" → false',
  '"¿Quién fue Cervantes?" → true, "Miguel de Cervantes"',
  '"How do I tie a bowline?" → true, "bowline knot"',
  '"¿cómo hago un nudo as de guía?" → true, "nudo as de guía"',
  '"and what are the symptoms?" (after talking about scurvy) → true, "scurvy symptoms"',
  // Without these, "Where do we meet if we can't reach each other?" was small talk (a joke about a park bench).
  '"Where do we meet if we get separated?" → true, "meeting point"',
  '"¿a qué es alérgica Marta?" → true, "alergias Marta"',
  '"¿y cuáles son los síntomas?" (after talking about scurvy) → true, "síntomas escorbuto"',
].join('\n');

/** The router's prompt: recent turns (shortened) and the message to classify. */
export function buildRouterPrompt(question: string, history: Turn[]): string {
  const recent = history.slice(-4).map((t) => `${t.role === 'user' ? 'User' : 'Assistant'}: ${t.content.replace(/\s+/g, ' ').slice(0, 300)}`);
  return recent.length ? `Conversation:\n${recent.join('\n')}\n\nLatest user message: ${question}` : `Latest user message: ${question}`;
}

const HEALTH_NOTE: Record<Lang, string> = {
  es: 'Responde solo a la afección que pregunta el usuario: no mezcles otras enfermedades de las fuentes. Usa primeros auxilios actuales: en mordedura de serpiente nada de torniquete, cortes ni succión (inmoviliza y pide ayuda urgente); en quemaduras, agua corriente fresca unos 20 minutos. Si una fuente contradice esto, no la sigas. Termina con una línea breve: «Información de referencia, no consejo médico.»',
  en: 'Answer only the condition the user asks about: do not mix in other conditions from the sources. Use current first aid: for snake bites no tourniquet, cutting or suction (keep still and get urgent help); for burns, cool running water for about 20 minutes. If a source contradicts this, do not follow it. End with one short line in the reply language stating this is reference information, not medical advice.',
};

/**
 * Builds without health features (src/lib/health.ts): Google Play lets only organization accounts ship an
 * assistant that gives medical answers. Health questions get this fixed answer instead of the model's.
 */
export function noHealthAnswer(lang: ReplyLanguage, emergencyNumber: string): string {
  const replies: Record<ReplyLanguage, string> = {
    es: `En esta versión no respondo preguntas de salud ni de primeros auxilios. Si es una emergencia, llama al ${emergencyNumber}.`,
    en: `In this version I don't answer health or first-aid questions. In an emergency, call ${emergencyNumber}.`,
    de: `In dieser Version beantworte ich keine Fragen zu Gesundheit oder Erster Hilfe. Wähle im Notfall ${emergencyNumber}.`,
    fr: `Dans cette version, je ne réponds pas aux questions de santé ou de premiers secours. En cas d’urgence, appelez le ${emergencyNumber}.`,
    it: `In questa versione non rispondo a domande sulla salute o sul primo soccorso. In caso di emergenza chiama il ${emergencyNumber}.`,
    pt: `Nesta versão não respondo a perguntas sobre saúde ou primeiros socorros. Em uma emergência, ligue para ${emergencyNumber}.`,
    ru: `В этой версии я не отвечаю на вопросы о здоровье и первой помощи. В экстренной ситуации звоните по номеру ${emergencyNumber}.`,
  };
  return replies[lang];
}

/** The same rule for whatever the question check misses (a follow-up like "and if it's serious?"). */
const NO_HEALTH_NOTE: Record<Lang, string> = {
  es: 'No des tratamientos médicos ni pasos de primeros auxilios (heridas, enfermedades, medicamentos): si te los piden, di solo que en esta versión no respondes preguntas de salud. El agua, la comida, el refugio, el fuego y la higiene no son temas de salud: respóndelos con normalidad, sin avisos de salud ni consejos de ir al médico.',
  en: "Don't give medical treatment or first-aid steps (injuries, illness, medicines): if asked, only say that in this version you don't answer health questions. Water, food, shelter, fire and hygiene are not health topics: answer them normally, with no health warnings and no advice to see a doctor.",
};

const HEALTH_TERMS = [
  'salud', 'medic', 'enferm', 'herid', 'quemad', 'sangr', 'dolor', 'fiebre', 'hipoterm', 'picad', 'mordedur',
  'fractur', 'envenen', 'intoxic', 'auxilio', 'sintom', 'infecc', 'dosis', 'pastill', 'embaraz', 'alergi',
  'health', 'medical', 'medicine', 'injur', 'wound', 'burn', 'bleed', 'pain', 'fever', 'hypotherm', 'bite',
  'sting', 'fractur', 'poison', 'first aid', 'symptom', 'infect', 'dose', 'pill', 'pregnan', 'allerg', 'cpr', 'rcp',
  // Emergencies that name no condition ("me he cortado", "swallowed bleach"): without health features these must
  // get the fixed answer, not the model's improvised first aid.
  'tragad', 'ingeri', 'desmay', 'inconscien', 'atragant', 'asfixi', 'vomit', 'diarrea', 'nausea', 'infarto', 'ictus',
  'convulsi', 'esguince', 'torniquete', 'vendaj', 'antibiot', 'paracetamol', 'ibuprofen', 'insulin', 'diabet',
  'conmocion', 'me he cortado', 'me corte', 'se ha cortado', 'se corto', 'golpe de calor',
  'swallow', 'unconscious', 'fainted', 'fainting', 'choking', 'diarrh', 'nause', 'heart attack', 'seizure', 'sprain',
  'concussion', 'tourniquet', 'bandag', 'aspirin', 'cut myself', 'cut my finger', 'cut my hand', 'heatstroke',
  'heat stroke',
  // Match the user's words independently of the chosen reply language. Normalization also strips the breve in й.
  'здоровь', 'медицин', 'лекарств', 'врач', 'первую помощь', 'первая помощь', 'первои помощи', 'травм', 'симптом', 'заболел',
  'боли', 'болят', 'боль', 'болезн', 'рану', 'рана', 'раны', 'ранен', 'порез', 'ожог', 'обжег', 'кровь', 'кровотеч', 'кровит', 'крови', 'лихорад',
  'высокая температура', 'меня температура', 'сбить температуру', 'грипп', 'простуд', 'гипотерм', 'переохлажден', 'лечить', 'лечени',
  'отрав', 'проглот', 'выпил отбеливатель', 'выпил хлорку', 'задыха', 'подавил', 'не дышит', 'без сознания', 'обморок', 'потерял сознание',
  'удуш', 'укус', 'перелом', 'сломал ногу', 'сломал руку', 'сердечн', 'инсульт', 'инфаркт', 'судорог', 'реанимац', 'слр',
  'аллерг', 'дозиров', 'таблет', 'антибиот', 'аспирин', 'парацетамол', 'ибупрофен', 'беременн', 'диабет', 'рвот', 'понос',
  'gesundheit', 'erste hilfe', 'verletz', 'wunde', 'verbrannt', 'verbrennung', 'blutet', 'blutung', 'fieber', 'schmerz',
  'vergift', 'geschluckt', 'bewusstlos', 'erstick', 'atmet nicht', 'geschnitten', 'tablette', 'medikament', 'wiederbeleb',
  'herzinfarkt', 'schlaganfall', 'unterkuhl', 'knochenbruch', 'schlangenbiss', 'kopfschmerz', 'bauchschmerz', 'brustschmerz',
  'sante', 'premiers secours', 'blessure', 'plaie', 'coupure', 'suis coupe', 'coupe le doigt', 'brulure', 'saign', 'fievre', 'douleur',
  'mal a la', 'mal au', 'empoison', 'avale', 'etouff', 'ne respire', 'reanimation', 'medecin', 'medicament', 'morsure',
  'salute', 'primo soccorso', 'ferit', 'sono tagliat', 'tagliato un dito', 'ustione', 'sanguin', 'febbre', 'dolore', 'avvelen', 'ingerito',
  'soffoc', 'non respira', 'rianimaz', 'farmaco', 'farmaci per', 'morso di', 'saude', 'primeiros socorros', 'ferid', 'cortei',
  'queimad', 'febre', 'dor de', 'dor no', 'dor na', 'veneno', 'engol', 'engasg', 'nao respira', 'desmai', 'remedio', 'comprimido',
];

/** Words a health term starts but that aren't about health ("paint", "medición", "carne picadilla"). */
const NOT_HEALTH = ['paint', 'medicion', 'sangria', 'picadill', 'burner', 'quemador', 'queimador', 'больш'];

/** Whether a question is about health/first aid (adds the "not medical advice" note, or gets noHealthAnswer). */
export function isHealthQuestion(question: string): boolean {
  const ws = words(question).filter((w) => !NOT_HEALTH.some((x) => w.startsWith(x)));
  const q = ` ${ws.join(' ')}`;
  // Word-prefix match so "interesting" doesn't hit "sting".
  return HEALTH_TERMS.some((t) => q.includes(` ${t}`));
}

/**
 * How the model meets the library: `chat` none (library off, or small talk), `sources`
 * excerpts arrive inside the user turn, `tools` the model calls search_library itself.
 */
export type PromptMode = 'chat' | 'sources' | 'tools';

export function systemPrompt(reply: ReplyLanguage, mode: PromptMode, opts: { health?: boolean; library?: boolean; noHealth?: boolean } = {}): string {
  const lang = reply === 'es' ? 'es' : 'en';
  const style = reply === lang ? STYLE[lang] : `${REPLY_RULE[reply]} Be clear, practical and concise. Use simple Markdown when it helps.`;
  // Answers from sources or tools get no small-talk lines: with them Apple Intelligence put a remark
  // about itself in the middle of a first-aid answer ("I like how my little corner of Nomad Pocket…").
  const parts = mode === 'chat' ? [CHAT[reply]] : [INTRO[lang], TOOLS_TONE[lang], style];
  if (opts.noHealth) parts.push(NO_HEALTH_NOTE[lang]);
  else if (opts.health) parts.push(HEALTH_NOTE[lang]);
  const base = parts.join(' ');
  if (mode !== 'chat') {
    const rules = mode === 'tools' ? TOOL_RULES[lang] : RAG_RULES[lang];
    const missing = lang === 'es' ? '' : ` If the results don't answer the question, say only "${notFoundLine(reply)}": don't answer from memory.`;
    return `${base}\n\n${rules}${missing}`;
  }
  return opts.library ? `${base}\n\n${LIBRARY_NOTE[reply]}` : base;
}

/** Renders packed sources as the numbered context block. */
export function formatSources(sources: PackedSource[]): string {
  return sources.map((s) => `[${s.n}] ${s.title}${s.page ? ` (p. ${s.page})` : ''}\n${s.passages.join('\n…\n')}`).join('\n\n');
}

// A question longer than this (pasted text, a long description) is sent once, after
// the sources: a second copy would take the room of the sources themselves.
const REPEAT_QUESTION_CHARS = 600;

/** What goes before and after the sources in a RAG user turn. */
function ragFrame(question: string, lang: ReplyLanguage): [before: string, after: string] {
  const label = lang === 'es' ? { src: 'Fuentes de la biblioteca', q: 'Pregunta' } : { src: 'Library sources', q: 'Question' };
  // Question first and last: small models lose track of it after long context.
  const first = question.length <= REPEAT_QUESTION_CHARS ? `${label.q}: ${question}\n\n` : '';
  return [`${first}${label.src}:\n\n`, `\n\n${label.q}: ${question}\n${FROM_SOURCES[lang]}`];
}

/**
 * Builds the final user turn for a RAG question. With no sources the model is
 * told the library had nothing so it can say so honestly.
 */
export function buildRagUserMessage(question: string, sources: PackedSource[], lang: ReplyLanguage): string {
  if (!sources.length) return `${noResults(lang)}\n\n${lang === 'es' ? 'Pregunta' : 'Question'}: ${question}`;
  const [before, after] = ragFrame(question, lang);
  return `${before}${formatSources(sources)}${after}`;
}

/** The RAG user turn without its sources (the question, maybe twice, and the labels): for the token budget. */
export function ragMessageFrame(question: string, lang: ReplyLanguage): string {
  return ragFrame(question, lang).join('');
}

/** Citation numbers actually used in an answer, e.g. "… [1][3]" → [1, 3]. */
export function citedNumbers(answer: string): number[] {
  const out = new Set<number>();
  for (const m of answer.matchAll(/\[(\d{1,2}(?:\s*[,–-]\s*\d{1,2})*)\]/g)) {
    for (const part of m[1].split(',')) {
      // "1-3" / "1–3" is a range: every source in it was cited.
      const [a, b] = part.split(/[–-]/).map((x) => Number(x.trim()));
      if (b && b >= a && b - a < 20) for (let n = a; n <= b; n++) out.add(n);
      else out.add(a);
    }
  }
  return [...out].filter((n) => n > 0).sort((a, b) => a - b);
}

// ---------------------------------------------------------------------------
// Conversation trimming

export type Turn = { role: 'user' | 'assistant'; content: string };

/** Keeps the most recent turns that fit in `budgetChars` (always whole turns). */
export function trimHistory(turns: Turn[], budgetChars: number): Turn[] {
  const out: Turn[] = [];
  let used = 0;
  for (let i = turns.length - 1; i >= 0; i--) {
    const cost = turns[i].content.length + 16;
    if (used + cost > budgetChars) break;
    out.unshift(turns[i]);
    used += cost;
  }
  // A conversation should not start with an assistant turn.
  while (out.length && out[0].role === 'assistant') out.shift();
  return out;
}

/** Removes reasoning blocks some models emit (<think>…</think>), also unterminated ones. */
export function stripThinking(text: string): string {
  // A chat template can supply the opening tag. Only the reply after </think> belongs in the transcript.
  const answer = text.replace(/<think>[\s\S]*?(<\/think>|$)/g, '').replace(/^[\s\S]*<\/think>/, '').trimStart();
  const tag = answer.lastIndexOf('<');
  if (tag >= 0 && ['<think>', '</think>'].some((t) => t.startsWith(answer.slice(tag)))) return answer.slice(0, tag);
  return answer;
}

/**
 * Removes a tool call written as text (Qwen3.5 4B once answered the second pass, where tools are off,
 * with `<tool_call><function=search_library>…`), also unterminated ones: the person would see it raw.
 */
export function stripToolCalls(text: string): string {
  return text
    .replace(/<tool_call>[\s\S]*?(<\/tool_call>|$)/g, '')
    .replace(/<function=[\s\S]*?(<\/function>|$)/g, '')
    .trim();
}
