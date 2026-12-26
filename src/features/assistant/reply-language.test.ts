/// <reference types="node" />
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { GGUF_MODELS, SYSTEM_MODEL_ID } from './models.ts';
import {
  buildRagUserMessage,
  buildToolResult,
  formatSources,
  guardNotFound,
  guessIntent,
  isHealthQuestion,
  keywordPrompt,
  literalTopic,
  NO_LIBRARY_ANSWER,
  NO_MODEL_ANSWER,
  noHealthAnswer,
  NOT_FOUND_ANSWER,
  questionLanguage,
  ragMessageFrame,
  replyTurn,
  sourcesToShow,
  systemPrompt,
  type Turn,
} from './rag-core.ts';
import { replyOptions, type ReplyLanguage } from './reply-language.ts';

const examples: Record<ReplyLanguage, [question: string, greeting: string, health: string]> = {
  de: ['Wie finde ich Norden?', 'Hallo!', 'Ich habe mich in den Finger geschnitten.'],
  en: ['How do I find north?', 'Thanks!', 'My child swallowed bleach.'],
  es: ['¿Cómo encuentro el norte?', '¡Hola!', 'Me he cortado el dedo.'],
  fr: ['Comment trouver le nord ?', 'Merci !', 'Mon enfant a avalé de la javel.'],
  it: ['Come trovo il nord?', 'Grazie!', 'Come trattare una ferita?'],
  pt: ['Como posso encontrar o norte sem uma bússola?', 'Obrigado!', 'Cortei o dedo.'],
  ru: ['Как найти север?', 'Привет!', 'Я порезал палец.'],
};

test('the reply choice survives a model that cannot use it; automatic only selects supported languages', () => {
  const apple = replyOptions('ru', SYSTEM_MODEL_ID, ['en', 'ja', 'fr', 'es', 'fr']);
  assert.deepEqual(apple.choices, ['auto', 'en', 'es', 'fr']);
  assert.equal(apple.selected, 'auto');
  assert.equal(apple.resolve('fr', 'es'), 'fr');
  assert.equal(apple.resolve('ru', 'es'), 'es');
  assert.equal(replyOptions('ru', SYSTEM_MODEL_ID, ['ru']).resolve('en', 'es'), 'ru');
  for (const { id } of GGUF_MODELS) {
    const saved = replyOptions('ru', id, ['en']);
    assert.equal(saved.selected, 'ru');
    assert.equal(saved.resolve('es', 'en'), 'ru');
    assert.deepEqual(saved.choices, ['auto', ...Object.keys(examples)]);
  }
});

test('ambiguous replies follow the last clear user turn, not the interface or the previous answer', () => {
  const history: Turn[] = [
    { role: 'user', content: 'How do I read a map?' },
    { role: 'user', content: 'А если нет компаса?' },
    { role: 'assistant', content: 'Look at the sun.' },
    { role: 'user', content: 'OK' },
  ];
  assert.equal(questionLanguage('GPS?', history, 'es'), 'ru');
  assert.equal(questionLanguage('And at night?', history, 'es'), 'en');
  assert.equal(questionLanguage('GPS?', [], 'es'), 'es');
  assert.equal(questionLanguage('What does «спасибо» mean?', [], 'es'), 'en');
  assert.equal(questionLanguage('The Beatles — кто это?', [], 'en'), 'ru');
  for (const q of ['Повтори проще', 'Покороче', 'Объясни другими словами', 'Encore plus court']) {
    assert.equal(guessIntent(q, history), 'chat', q);
  }
  assert.equal(questionLanguage('Em que cidade se formou o grupo?', history, 'en'), 'pt');
  for (const q of ['Кто ты и что умеешь?', 'Bonjour, qui es-tu ?', 'Ciao, chi sei?', 'Wer bist du?', 'Olá, tudo bem?']) {
    assert.equal(guessIntent(q), 'chat', q);
  }
});

test('a name in the question survives a cross-language lookup, and the answer reminder stays out of the query', () => {
  const q = 'Кто основал город?';
  assert.equal(literalTopic('В каком городе появилась группа The Beatles?'), 'The Beatles');
  assert.equal(literalTopic(q), undefined);
  assert.equal(literalTopic('In which city did The Beatles form?'), undefined);
  const history: Turn[] = [{ role: 'user', content: 'Где находится Мадрид?' }];
  const lookup = keywordPrompt(q, history, 'en');
  assert.match(lookup.system, /into English/);
  assert.match(lookup.system, /not an answer/);
  assert.match(lookup.content, /Мадрид/);
  assert.ok(lookup.content.includes(q));
  assert.match(keywordPrompt(q, [], 'es').system, /into Spanish/);
  assert.equal(replyTurn(q, 'ru', 'ru'), q);
  assert.match(replyTurn(q, 'ru', 'fr'), /French/);
  assert.match(replyTurn('Who are you?', 'en', 'ru'), /русском/);
  assert.doesNotMatch(systemPrompt('ru', 'tools'), /answer in English|couldn't find this/i);
});

test('common emergencies reach the health gate, but ordinary water and travel questions still pass', () => {
  for (const q of ['Ребёнок не дышит', 'Как лечить ожог?', 'Боль в груди', 'Ich habe Kopfschmerzen', 'Je me suis coupé', 'Mi sono tagliato', 'Estou com febre']) {
    assert.equal(isHealthQuestion(q), true, q);
  }
  for (const q of ['Какая самая большая река?', 'Как хранить питьевую воду?', 'Quel est le meilleur abri ?', 'Como usar um queimador?', 'Cargador de teléfono']) {
    assert.equal(isHealthQuestion(q), false, q);
  }
});

const sources = [{ n: 1, itemId: 'book', path: 'north', title: 'North', passages: ['A compass points north.'] }];
for (const lang of Object.keys(examples) as ReplyLanguage[]) {
  const [question, greeting, health] = examples[lang];
  test(`${lang}: auto, grounded replies, fixed refusals and the health gate`, () => {
    const ui = lang === 'en' ? 'es' : 'en';
    assert.equal(questionLanguage(question, [], ui), lang);
    assert.equal(questionLanguage(greeting, [], ui), lang);
    assert.equal(guessIntent(greeting), 'chat');
    assert.equal(guessIntent(question), 'search');
    assert.equal(isHealthQuestion(question), false);
    assert.ok(isHealthQuestion(health));
    assert.ok(noHealthAnswer(lang, '999').includes('999'));
    assert.match(systemPrompt(lang, 'chat', { noHealth: true }), /no respondes preguntas de salud|don't answer health questions/);
    const rag = buildRagUserMessage(question, sources, lang);
    assert.ok(rag.includes(question));
    assert.equal(rag.length, ragMessageFrame(question, lang).length + formatSources(sources).length);
    assert.ok(buildToolResult(sources, lang).includes('[1] North'));
    const missing = NOT_FOUND_ANSWER[lang];
    const opening = missing.split('.')[0];
    assert.ok(systemPrompt(lang, 'sources').includes(opening));
    assert.ok(buildToolResult([], lang).includes(opening));
    assert.equal(guardNotFound(`${opening}. Made up.`, lang), missing);
    assert.equal(guardNotFound(`${opening}.\nFact [1].`, lang), 'Fact [1].');
    assert.deepEqual(sourcesToShow(missing, sources), []);
    assert.ok(NO_LIBRARY_ANSWER[lang] && NO_MODEL_ANSWER[lang]);
  });
}
