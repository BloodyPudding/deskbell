// Общее для обработчиков: зависимости, режимы, уведомления владельцу.
import type { Api } from 'grammy';
import type { InlineKeyboard } from 'grammy';
import { cut, inQuietHours, parseWindow } from './checks.ts';
import type { config, Mode } from './config.ts';
import { PROVIDERS, parseModelId } from './llm.ts';
import type { Ask, Probe } from './llm.ts';
import type { Health } from './health.ts';
import type { Understand } from './media.ts';
import type { Store } from './store.ts';

export type Config = typeof config;

export interface Deps {
  config: Config;
  store: Store;
  ask: Ask;
  probe: Probe;
  /** Расшифровка голосовых и описание фото. Нет — вложения остаются пометкой и уходят черновиком. */
  understand?: Understand;
  /** Состояние связи с Telegram. Нет — слежения нет (так в тестах). */
  health?: Health;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  log: (message: string) => void;
  facts: () => string;
}

const MODES: readonly Mode[] = ['auto', 'draft', 'off'];
const isMode = (v: string | undefined): v is Mode => MODES.includes(v as Mode);

export function globalMode(d: Deps): Mode {
  const v = d.store.get('mode');
  return isMode(v) ? v : d.config.defaultMode;
}

/** Тихие часы: выбранные в меню важнее .env. «off» в базе значит, что владелец их выключил. */
export function getQuiet(d: Deps): string | undefined {
  const v = d.store.get('quiet');
  if (v === 'off') return undefined;
  if (v && parseWindow(v)) return v;
  return d.config.quietHours;
}

export type SpeakAs = 'secretary' | 'owner';

/** Как говорит бот: сохранённое кнопкой в меню важнее значения из .env. */
export function getSpeakAs(d: Deps): SpeakAs {
  const v = d.store.get('speakas');
  return v === 'secretary' || v === 'owner' ? v : d.config.speakAs;
}

/** Подражать ли манере владельца в режиме «как я»: выбор в меню главнее .env. */
export function getMimicStyle(d: Deps): boolean {
  const v = d.store.get('style');
  return v === 'on' ? true : v === 'off' ? false : d.config.mimicStyle;
}

/** Заметка владельца об одном собеседнике («клиент», «мама»). Имён в ней быть не должно: она уходит в модель. */
export function getChatNote(d: Deps, chatKey: string): string | undefined {
  return d.store.get(`chat:${chatKey}:note`) || undefined;
}

export function setChatNote(d: Deps, chatKey: string, note: string | undefined): void {
  if (note?.trim()) d.store.set(`chat:${chatKey}:note`, note.trim());
  else d.store.del(`chat:${chatKey}:note`);
}

/**
 * Какая модель разбирает голосовые и фото. MEDIA_MODEL из .env главнее. Иначе, если владелец включил разбор кнопкой в настройках,
 * берётся первая Gemini из цепочки: она одной моделью слушает звук и смотрит картинки. Нет такой — разбор выключен.
 */
export function getMediaModel(d: Deps): string | undefined {
  if (d.config.mediaModel) return d.config.mediaModel;
  if (d.store.get('media') !== 'on') return undefined;
  return getModels(d).find((m) => m.startsWith('gemini:'));
}

/** Есть ли чем разбирать вложения прямо сейчас. */
export const mediaEnabled = (d: Deps): boolean => Boolean(d.understand && getMediaModel(d));

export function chatMode(d: Deps, chatKey: string): Mode | undefined {
  const v = d.store.get(`chat:${chatKey}:mode`);
  return isMode(v) ? v : undefined;
}

const STRICTNESS: Record<Mode, number> = { auto: 0, draft: 1, off: 2 };

/** Из общего режима и режима чата действует более строгий. */
export function effectiveMode(d: Deps, chatKey: string): Mode {
  const g = globalMode(d);
  const c = chatMode(d, chatKey);
  return c && STRICTNESS[c] > STRICTNESS[g] ? c : g;
}

export function getBusy(d: Deps): string | undefined {
  const raw = d.store.get('busy');
  if (!raw) return undefined;
  try {
    const b = JSON.parse(raw) as { text: string; until?: number };
    if (b.until && b.until <= d.now().getTime()) {
      d.store.del('busy');
      return undefined;
    }
    return b.text;
  } catch {
    return undefined;
  }
}

/** Сколько часов бот молчит в чате после твоего сообщения. Выбор в меню главнее .env; 0 — не уступать совсем. */
export function getTakeoverHours(d: Deps): number {
  const raw = d.store.get('takeover_hours');
  const v = raw === undefined ? NaN : Number(raw);
  return Number.isFinite(v) && v >= 0 && v <= 48 ? v : d.config.takeoverHours;
}

/** Когда у этого чата кончится уступка, или undefined, если бот сейчас не уступает. */
export function takeoverUntil(d: Deps, chatKey: string): number | undefined {
  const hours = getTakeoverHours(d);
  const ts = Number(d.store.get(`takeover:${chatKey}`) ?? 0);
  if (hours <= 0 || ts <= 0) return undefined;
  const until = ts + hours * 3_600_000;
  return d.now().getTime() < until ? until : undefined;
}

export function takeoverActive(d: Deps, chatKey: string): boolean {
  return takeoverUntil(d, chatKey) !== undefined;
}

/** Сообщение владельцу в личку с ботом. Без звука в тихие часы; тревога о срочном сама решает, нужен ли звук. */
export async function notifyOwner(api: Api, d: Deps, text: string, opts: { loud?: boolean; keyboard?: InlineKeyboard } = {}): Promise<number | undefined> {
  try {
    const sent = await api.sendMessage(d.config.ownerId, cut(text, 4000), {
      disable_notification: opts.loud === undefined ? inQuietHours(getQuiet(d), d.now(), d.config.timezone) : !opts.loud,
      ...(opts.keyboard ? { reply_markup: opts.keyboard } : {}),
    });
    return sent.message_id;
  } catch (e) {
    // Чаще всего владелец не нажал Start у бота: Telegram не даёт боту писать первым.
    d.log(`не смог написать владельцу: ${e instanceof Error ? e.message : String(e)}`);
    return undefined;
  }
}

// ——— Фоновые задачи ———
// grammY обрабатывает обновления по очереди: долгий запрос к модели внутри обработчика заблокировал бы и кнопки,
// и входящие сообщения. Поэтому долгое уходит в фон, а обработчик сразу возвращается.

const background_ = new Set<Promise<void>>();

export function background(d: Deps, what: string, fn: () => Promise<unknown>): void {
  const p = fn().then(
    () => undefined,
    (e) => d.log(`ошибка в фоне (${what}): ${e instanceof Error ? e.message : String(e)}`),
  );
  background_.add(p);
  void p.finally(() => background_.delete(p));
}

/** Дождаться всех фоновых задач. Нужно тестам и остановке. */
export async function backgroundIdle(): Promise<void> {
  while (background_.size) await Promise.all([...background_]);
}

// ——— Цепочка моделей ———
// Значение из .env — запасное. Как только владелец поменял цепочку кнопками в меню, действует сохранённая в базе.

/** Почему запись не годится как модель, или null, если годится. */
export function modelProblem(id: string): string | null {
  let provider: string;
  try {
    provider = parseModelId(id).provider;
  } catch {
    return `«${id}»: нужен вид провайдер:модель, например gemini:имя-модели`;
  }
  return PROVIDERS.includes(provider) ? null : `«${id}»: провайдера «${provider}» нет, доступны: ${PROVIDERS.join(', ')}`;
}

export function getModels(d: Deps): string[] {
  try {
    const stored = JSON.parse(d.store.get('models') ?? 'null') as unknown;
    if (Array.isArray(stored) && stored.length && stored.every((m) => typeof m === 'string' && !modelProblem(m))) return stored as string[];
  } catch {
    // Битое значение в базе не должно ронять бота: берём цепочку из .env.
  }
  return d.config.models;
}

export const modelsAreCustom = (d: Deps): boolean => getModels(d) !== d.config.models;

export function setModels(d: Deps, list: string[]): void {
  d.store.set('models', JSON.stringify(list));
}

export function resetModels(d: Deps): void {
  d.store.del('models');
}
