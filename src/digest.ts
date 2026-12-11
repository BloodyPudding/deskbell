// Сводка за сутки: по кнопке и раз в день в DIGEST_HOUR.
import type { Bot } from 'grammy';
import { notifyOwner } from './app.ts';
import type { Deps } from './app.ts';
import { healthLines } from './health.ts';

export function digestText(d: Deps): string {
  const since = d.now().getTime() - 24 * 3_600_000;
  const msgs = d.store.countsSince(since);
  const drafts = d.store.draftsSince(since);
  const edited = d.store.editedSentSince(since);
  const notes = d.store.openNotes();
  const lines = [
    '📊 За последние сутки',
    `Тебе написали: ${msgs.them} · секретарь ответил: ${msgs.bot} · ты сам: ${msgs.owner}`,
    `Черновики: отправлено ${drafts.sent - edited} без правок${edited ? ` и ${edited} с правкой` : ''}, пропущено ${drafts.skipped}, ждут тебя ${drafts.pending}${drafts.expired ? `, просрочено ${drafts.expired}` : ''}`,
  ];
  if (notes.length) {
    lines.push('', 'Просили передать:');
    for (const n of notes.slice(0, 15)) lines.push(`• ${n.label}: ${n.text}`);
    if (notes.length > 15) lines.push(`…и ещё ${notes.length - 15}. Все: меню → Передать`);
  } else {
    lines.push('', 'Передавать нечего.');
  }
  lines.push('', ...healthLines(d));
  return lines.join('\n');
}

/** Раз в минуту проверяет, не пора ли слать ежедневную сводку. */
export function startScheduler(bot: Bot, d: Deps): ReturnType<typeof setInterval> | undefined {
  if (d.config.digestHour === undefined) return undefined;
  const hour = d.config.digestHour;
  return setInterval(() => {
    const now = d.now();
    const local = new Intl.DateTimeFormat('en-CA', { timeZone: d.config.timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(now);
    const get = (t: string) => local.find((p) => p.type === t)?.value ?? '';
    const day = `${get('year')}-${get('month')}-${get('day')}`;
    if (Number(get('hour')) !== hour || d.store.get('digest_day') === day) return;
    d.store.set('digest_day', day);
    void notifyOwner(bot.api, d, digestText(d));
  }, 60_000);
}
