// «Бот жив»: следим, отвечает ли Telegram, и показываем в сводке и в «Состоянии», как дела у моделей.
// Если процесс умер совсем, об этом ничего не скажет он сам; для этого есть Restart=always в unit-файле и пуш-проверка со стороны.
import type { Bot } from 'grammy';
import { notifyOwner } from './app.ts';
import type { Deps } from './app.ts';

export interface Health {
  startedAt: number;
  /** Когда getUpdates последний раз вернулся без ошибки. Долгий опрос возвращается раз в полминуты и без сообщений. */
  lastPoll: number;
  /** С какого момента связи нет, если пропажа уже замечена. */
  outageSince?: number;
}

const OUTAGE_AFTER_MS = 3 * 60_000;
const FRESH_MS = 60_000;

export const makeHealth = (now: number): Health => ({ startedAt: now, lastPoll: now });

/** Прослойка для bot.api: каждый удачный getUpdates отмечается как признак живой связи. */
export function pollTracker(h: Health, now: () => number = Date.now) {
  return async (prev: (method: string, payload: unknown, signal?: AbortSignal) => Promise<{ ok: boolean }>, method: string, payload: unknown, signal?: AbortSignal) => {
    const res = await prev(method, payload, signal);
    if (method === 'getUpdates' && res.ok) h.lastPoll = now();
    return res;
  };
}

/** Что изменилось за проверку: связь пропала (lost — момент последнего удачного опроса) или вернулась (restored). */
export function checkHealth(h: Health, now: number): { lost?: number; restored?: { from: number; to: number } } {
  const gap = now - h.lastPoll;
  if (h.outageSince === undefined && gap > OUTAGE_AFTER_MS) {
    h.outageSince = h.lastPoll;
    return { lost: h.lastPoll };
  }
  if (h.outageSince !== undefined && gap < FRESH_MS) {
    const restored = { from: h.outageSince, to: h.lastPoll };
    h.outageSince = undefined;
    return { restored };
  }
  return {};
}

const clock = (d: Deps, ts: number, withDay = false) =>
  new Intl.DateTimeFormat('ru-RU', { timeZone: d.config.timezone, ...(withDay ? { day: '2-digit', month: '2-digit' } : {}), hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(ts);

/** Строки для сводки и «Состояния»: работаю ли, сколько раз за сутки пропадали модели и связь, когда модель отвечала последний раз. */
export function healthLines(d: Deps): string[] {
  const since = d.now().getTime() - 24 * 3_600_000;
  const fails = d.store.countEvents('fail', since);
  const drops = d.store.countEvents('network', since);
  const last = d.store.lastModelEvent();
  const lines: string[] = [];
  if (d.health) lines.push(`🟢 Работаю с ${clock(d, d.health.startedAt, true)}`);
  lines.push(`Модели: ни одна не ответила ${fails} раз за сутки · последний ответ ${last ? `${clock(d, last.ts, true)} (${last.model.replace(/^[a-z]+:/, '')})` : 'ещё не было'}`);
  if (drops) lines.push(`🔌 Связь с Telegram пропадала: ${drops} раз за сутки`);
  return lines;
}

/** Раз в полминуты: пропажу связи пишет в лог, возвращение с оценкой простоя сообщает владельцу (пока связи не было, написать ему было нечем). */
export function startWatchdog(bot: Bot, d: Deps): ReturnType<typeof setInterval> | undefined {
  const h = d.health;
  if (!h) return undefined;
  const timer = setInterval(() => {
    const now = d.now().getTime();
    const change = checkHealth(h, now);
    if (change.lost !== undefined) d.log(`нет связи с Telegram с ${new Date(change.lost).toISOString()}`);
    if (change.restored) {
      const { from, to } = change.restored;
      const minutes = Math.max(1, Math.round((to - from) / 60_000));
      d.log(`связь с Telegram вернулась, простой около ${minutes} мин`);
      d.store.addEvent({ ts: to, chatKey: '', label: 'Telegram', kind: 'network', model: '', reason: `связи не было около ${minutes} мин` });
      void notifyOwner(bot.api, d, `🔌 Связь с Telegram пропадала с ${clock(d, from)} примерно на ${minutes} мин. Сообщения, которые пришли за это время, Telegram доставит сам, если не прошло больше суток.`);
    }
  }, 30_000);
  timer.unref();
  return timer;
}
