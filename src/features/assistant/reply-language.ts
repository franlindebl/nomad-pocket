// Reply choices are independent of the interface and of the languages of downloaded books.
import { SYSTEM_MODEL_ID } from './models.ts';

const LANGUAGES = ['de', 'en', 'es', 'fr', 'it', 'pt', 'ru'] as const;
export type ReplyLanguage = (typeof LANGUAGES)[number];
export type ReplyPreference = 'auto' | ReplyLanguage;

/** Keep the saved choice when switching models. Only the system model reports its own language list. */
export function replyOptions(preference: ReplyPreference, modelId: string | null, systemLanguages?: string[]) {
  const languages = modelId === SYSTEM_MODEL_ID ? LANGUAGES.filter((l) => (systemLanguages ?? ['en', 'es']).includes(l)) : LANGUAGES;
  const choices: ReplyPreference[] = ['auto', ...languages];
  const selected: ReplyPreference = choices.includes(preference) ? preference : 'auto';
  function resolve(input: ReplyLanguage, ui: 'es' | 'en'): ReplyLanguage {
    if (selected !== 'auto') return selected;
    if (languages.includes(input)) return input;
    return languages.includes(ui) ? ui : languages[0] ?? ui;
  }
  return { choices, selected, resolve };
}
