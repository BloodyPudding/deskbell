// Резервные копии базы и заметок владельца раз в сутки. Заметки нельзя пересоздать, а в базе настройки и переписка.
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { localDayHour } from './checks.ts';
import { notifyOwner } from './app.ts';
import type { Deps } from './app.ts';
import type { Bot } from 'grammy';

const DB_FILE = /^deskbell-\d{4}-\d{2}-\d{2}\.db$/;
const FACTS_FILE = /^facts-\d{4}-\d{2}-\d{2}\.md$/;

/** Делает копию на сегодняшнюю дату и убирает самые старые, оставляя backupKeep штук. Возвращает путь к копии базы. */
export async function runBackup(d: Deps): Promise<string> {
  const dir = d.config.backupDir;
  if (!dir) throw new Error('BACKUP_DIR не задан');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const { day } = localDayHour(d.now(), d.config.timezone);
  const dbCopy = join(dir, `deskbell-${day}.db`);
  rmSync(dbCopy, { force: true });
  await d.store.backupTo(dbCopy);
  chmodSync(dbCopy, 0o600);
  if (existsSync(d.config.factsPath)) {
    const factsCopy = join(dir, `facts-${day}.md`);
    copyFileSync(d.config.factsPath, factsCopy);
    chmodSync(factsCopy, 0o600);
  }
  const keep = Math.max(1, Math.floor(d.config.backupKeep));
  for (const pattern of [DB_FILE, FACTS_FILE]) {
    const files = readdirSync(dir).filter((f) => pattern.test(f)).sort();
    for (const old of files.slice(0, Math.max(0, files.length - keep))) rmSync(join(dir, old), { force: true });
  }
  return dbCopy;
}

/** Раз в десять минут проверяет, не пора ли сделать копию: после BACKUP_HOUR и один раз за день. Пропущенное из-за перезапуска догоняет. */
export function startBackups(bot: Bot, d: Deps): ReturnType<typeof setInterval> | undefined {
  if (!d.config.backupDir) return undefined;
  let running = false;
  const tick = async () => {
    if (running) return;
    const { day, hour } = localDayHour(d.now(), d.config.timezone);
    if (hour < d.config.backupHour || d.store.get('backup_day') === day) return;
    running = true;
    try {
      await runBackup(d);
      d.store.set('backup_day', day);
      d.store.set('backup_last', String(d.now().getTime()));
      d.store.del('backup_error');
      d.log('резервная копия сделана');
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      d.log(`резервная копия не удалась: ${msg}`);
      d.store.set('backup_error', msg);
      // Сообщаем один раз в день: молчаливый сбой бэкапа обнаруживается слишком поздно.
      if (d.store.get('backup_fail_day') !== day) {
        d.store.set('backup_fail_day', day);
        await notifyOwner(bot.api, d, `⚠️ Не получилось сделать резервную копию: ${msg}`);
      }
    } finally {
      running = false;
    }
  };
  void tick();
  const timer = setInterval(() => void tick(), 10 * 60_000);
  timer.unref();
  return timer;
}
