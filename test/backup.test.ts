// Резервные копии: файл на каждый день, ротация, права, расписание.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runBackup, startBackups } from '../src/backup.ts';
import { OWNER, setup } from './helpers.ts';

function sandbox(overrides: Record<string, unknown> = {}, now?: () => Date) {
  const root = mkdtempSync(join(tmpdir(), 'deskbell-backup-'));
  const factsPath = join(root, 'facts.md');
  writeFileSync(factsPath, '- Работаю с 10 до 19\n');
  const t = setup({ now, overrides: { backupDir: join(root, 'copies'), backupHour: 4, backupKeep: 2, factsPath, ...overrides } });
  return { t, root, dir: join(root, 'copies'), done: () => rmSync(root, { recursive: true, force: true }) };
}

test('копия базы настоящая: открывается и содержит данные; заметки копируются рядом', async () => {
  const s = sandbox();
  try {
    s.t.store.set('mode', 'draft');
    s.t.store.addMessage('c', 'them', 'привет', 1);
    const path = await runBackup(s.t.deps);
    assert.match(path, /deskbell-2026-12-10\.db$/);
    const copy = new DatabaseSync(path, { readOnly: true });
    assert.equal((copy.prepare("SELECT value FROM kv WHERE key = 'mode'").get() as { value: string }).value, 'draft');
    assert.equal((copy.prepare('SELECT text FROM messages').get() as { text: string }).text, 'привет');
    copy.close();
    assert.equal(readFileSync(join(s.dir, 'facts-2026-12-10.md'), 'utf8'), '- Работаю с 10 до 19\n');
    // Переписка и заметки закрыты для других пользователей системы.
    assert.equal(statSync(path).mode & 0o077, 0);
    assert.equal(statSync(s.dir).mode & 0o077, 0);
  } finally {
    s.done();
  }
});

test('ротация: остаются только последние BACKUP_KEEP копий, повтор в тот же день перезаписывает', async () => {
  const s = sandbox();
  try {
    await runBackup(s.t.deps); // создаёт каталог
    for (const day of ['2026-12-01', '2026-12-02', '2026-12-03']) {
      writeFileSync(join(s.dir, `deskbell-${day}.db`), 'старая');
      writeFileSync(join(s.dir, `facts-${day}.md`), 'старые заметки');
    }
    writeFileSync(join(s.dir, 'чужой-файл.txt'), 'не трогать');
    await runBackup(s.t.deps);
    await runBackup(s.t.deps);
    assert.deepEqual(readdirSync(s.dir).sort(), ['deskbell-2026-12-03.db', 'deskbell-2026-12-10.db', 'facts-2026-12-03.md', 'facts-2026-12-10.md', 'чужой-файл.txt'].sort());
  } finally {
    s.done();
  }
});

test('без BACKUP_DIR копий нет: планировщик не запускается', async () => {
  const t = setup();
  assert.equal(startBackups(t.bot, t.deps), undefined);
  await assert.rejects(runBackup(t.deps), /BACKUP_DIR не задан/);
});

test('планировщик: до нужного часа ждёт, после делает один раз в день', async () => {
  // 02:00 по Москве: рано.
  const early = sandbox({}, () => new Date('2026-12-09T23:00:00Z'));
  // 14:05 по Москве: пора.
  const due = sandbox();
  try {
    const t1 = startBackups(early.t.bot, early.t.deps);
    await new Promise((r) => setTimeout(r, 50));
    clearInterval(t1);
    assert.equal(early.t.store.get('backup_day'), undefined);

    const t2 = startBackups(due.t.bot, due.t.deps);
    await new Promise((r) => setTimeout(r, 200));
    clearInterval(t2);
    assert.equal(due.t.store.get('backup_day'), '2026-12-10');
    assert.ok(Number(due.t.store.get('backup_last')) > 0);
    assert.deepEqual(readdirSync(due.dir).filter((f) => f.endsWith('.db')), ['deskbell-2026-12-10.db']);

    // Второй запуск в тот же день ничего не делает.
    writeFileSync(join(due.dir, 'deskbell-2026-12-10.db'), 'метка');
    const t3 = startBackups(due.t.bot, due.t.deps);
    await new Promise((r) => setTimeout(r, 100));
    clearInterval(t3);
    assert.equal(readFileSync(join(due.dir, 'deskbell-2026-12-10.db'), 'utf8'), 'метка');
  } finally {
    early.done();
    due.done();
  }
});

test('сбой копии: причина запоминается, владельцу один раз в день приходит предупреждение', async () => {
  const s = sandbox();
  try {
    // Каталог «внутри файла»: ENOTDIR на любой системе. Путь вроде /proc/x/y на Linux заставляет mkdirSync крутиться бесконечно.
    writeFileSync(join(s.root, 'файл'), 'это файл, а не каталог');
    s.t.deps.config.backupDir = join(s.root, 'файл', 'копии');
    const timer = startBackups(s.t.bot, s.t.deps);
    await new Promise((r) => setTimeout(r, 200));
    clearInterval(timer);
    assert.ok(s.t.store.get('backup_error'));
    assert.equal(s.t.store.get('backup_day'), undefined, 'день не отмечен, копия будет повторена');
    const warnings = s.t.sentTo(OWNER).filter((c) => /резервную копию/.test(String(c.payload.text)));
    assert.equal(warnings.length, 1);
    const again = startBackups(s.t.bot, s.t.deps);
    await new Promise((r) => setTimeout(r, 200));
    clearInterval(again);
    assert.equal(s.t.sentTo(OWNER).filter((c) => /резервную копию/.test(String(c.payload.text))).length, 1, 'второе предупреждение за день не шлём');
  } finally {
    s.done();
  }
});
