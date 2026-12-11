// Учёт одобрений черновиков и подсказка «пора включить авто» (только подсказка с кнопкой, сам бот режим не меняет).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { cleanStreak } from '../src/drafts.ts';
import { digestText } from '../src/digest.ts';
import { globalMode } from '../src/app.ts';
import { Store } from '../src/store.ts';
import { GUEST, OWNER, buttons, decision, setup } from './helpers.ts';

type T = ReturnType<typeof setup>;
const reply = (text = 'Принято') => decision({ action: 'reply', reply: text });
const suggestions = (t: T) => t.sentTo(OWNER).filter((c) => String(c.payload.text).startsWith('💡'));

/** Собеседник пишет, бот приносит черновик, владелец его отправляет (по желанию сначала правит). */
async function approveOne(t: T, edit = false) {
  await t.guestSays('привет');
  await t.business.flush();
  const id = t.store.pendingDrafts().at(-1)!.id;
  if (edit) {
    await t.ownerPresses(`d:edit:${id}`);
    await t.ownerSays('Другой текст');
  }
  await t.ownerPresses(`d:send:${id}`);
  return id;
}

test('база, созданная до учёта одобрений, получает недостающие столбцы', () => {
  const dir = mkdtempSync(join(tmpdir(), 'deskbell-migrate-'));
  try {
    const path = join(dir, 'old.db');
    const old = new DatabaseSync(path);
    old.exec(`CREATE TABLE drafts (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_key TEXT NOT NULL, chat_id INTEGER NOT NULL, conn_id TEXT NOT NULL, label TEXT NOT NULL,
      incoming TEXT NOT NULL, reply TEXT NOT NULL, reason TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL);
      INSERT INTO drafts (chat_key, chat_id, conn_id, label, incoming, reply, reason, created_at) VALUES ('1', 1, 'c', 'Аня', 'привет', 'здравствуйте', 'старый', 5);`);
    old.close();
    const s = new Store(path);
    const d = s.getDraft(1)!;
    assert.equal(d.reply, 'здравствуйте');
    assert.equal(d.edited, false);
    assert.equal(d.autoable, false);
    s.setDraftReply(1, 'новый');
    assert.equal(s.getDraft(1)!.edited, true);
    s.close();
    // Повторное открытие той же базы не падает на уже добавленных столбцах.
    new Store(path).close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cleanStreak: считает подряд отправленные без правок от самого свежего', () => {
  const sent = { status: 'sent', edited: false };
  assert.equal(cleanStreak([sent, sent, sent]), 3);
  assert.equal(cleanStreak([sent, { status: 'sent', edited: true }, sent]), 1);
  assert.equal(cleanStreak([{ status: 'skipped', edited: false }, sent]), 0);
  assert.equal(cleanStreak([]), 0);
});

test('«ответил бы сам» помечается только когда задерживает один режим черновиков', async () => {
  const t = setup({
    overrides: { defaultMode: 'draft' },
    answers: [reply(), decision({ action: 'hold', reply: 'Обсудим лично', reason: 'цена' }), reply('Это 5000 рублей')],
  });
  for (const m of ['привет', 'сколько стоит?', 'а точно?']) {
    await t.guestSays(m);
    await t.business.flush();
  }
  const drafts = t.store.recentAutoable(10);
  assert.deepEqual(drafts, [], 'решённых пока нет');
  // pendingDrafts оставляет только последний, остальные закрыты как устаревшие: смотрим по базе напрямую.
  const all = [1, 2, 3].map((id) => t.store.getDraft(id)!);
  assert.deepEqual(all.map((d) => d.autoable), [true, false, false]);
});

test('правка текста (вручную или «Короче») помечает черновик правленным, и сводка это показывает', async () => {
  const t = setup({ overrides: { defaultMode: 'draft' }, answers: [reply(), reply(), reply()] });
  const plain = await approveOne(t);
  const edited = await approveOne(t, true);
  assert.equal(t.store.getDraft(plain)!.edited, false);
  assert.equal(t.store.getDraft(edited)!.edited, true);
  assert.match(digestText(t.deps), /отправлено 1 без правок и 1 с правкой/);
});

test('десять черновиков подряд без правок: приходит подсказка с кнопкой, режим не меняется', async () => {
  const t = setup({ overrides: { defaultMode: 'draft' }, answers: Array.from({ length: 12 }, () => reply()) });
  for (let i = 0; i < 9; i++) await approveOne(t);
  assert.equal(suggestions(t).length, 0, 'девяти мало');
  await approveOne(t);
  assert.equal(suggestions(t).length, 1);
  const msg = suggestions(t)[0]!.payload;
  assert.deepEqual(buttons(msg).map((b) => b.callback_data), ['n:mode:auto']);
  assert.equal(globalMode(t.deps), 'draft', 'без нажатия режим остаётся прежним');
  // Раз в неделю, не после каждого следующего.
  await approveOne(t);
  assert.equal(suggestions(t).length, 1);
  // Кнопка делает то, что обещает.
  await t.ownerPresses('n:mode:auto');
  assert.equal(globalMode(t.deps), 'auto');
});

test('правка в серии сбивает счёт: подсказки нет, пока не наберётся новая чистая серия', async () => {
  const t = setup({ overrides: { defaultMode: 'draft' }, answers: Array.from({ length: 22 }, () => reply()) });
  for (let i = 0; i < 9; i++) await approveOne(t);
  await approveOne(t, true);
  for (let i = 0; i < 9; i++) await approveOne(t);
  assert.equal(suggestions(t).length, 0, 'после правки чистых только девять');
  await approveOne(t);
  assert.equal(suggestions(t).length, 1);
});

test('пропущенный черновик тоже обрывает серию', async () => {
  const t = setup({ overrides: { defaultMode: 'draft' }, answers: Array.from({ length: 14 }, () => reply()) });
  for (let i = 0; i < 9; i++) await approveOne(t);
  await t.guestSays('ещё');
  await t.business.flush();
  await t.ownerPresses(`d:skip:${t.store.pendingDrafts().at(-1)!.id}`);
  await approveOne(t);
  assert.equal(suggestions(t).length, 0);
});

test('в одном чате: общий режим «Авто», у чата «Черновики» — после пяти без правок предлагается вернуть ему общий', async () => {
  const t = setup({ overrides: { defaultMode: 'auto' }, answers: Array.from({ length: 6 }, () => reply()) });
  await t.ownerPresses(`c:draft:${GUEST}`);
  for (let i = 0; i < 4; i++) await approveOne(t);
  assert.equal(suggestions(t).length, 0);
  await approveOne(t);
  assert.equal(suggestions(t).length, 1);
  assert.deepEqual(buttons(suggestions(t)[0]!.payload).map((b) => b.callback_data), [`c:inherit:${GUEST}`]);
  assert.match(String(suggestions(t)[0]!.payload.text), /Аня/);
});

test('когда общий режим уже «Авто» и в чате нет своих ограничений, подсказки нет', async () => {
  // Черновики здесь приходят только по решению модели, а не из-за режима: «ответил бы сам» не набирается.
  const t = setup({ overrides: { defaultMode: 'auto' }, answers: Array.from({ length: 12 }, () => decision({ action: 'hold', reply: 'Обсудим лично', reason: 'цена' })) });
  for (let i = 0; i < 11; i++) await approveOne(t);
  assert.equal(suggestions(t).length, 0);
});

test('черновик, закрытый автоматически (пришёл новее), серию не обрывает', async () => {
  const t = setup({ overrides: { defaultMode: 'draft' }, answers: Array.from({ length: 14 }, () => reply()) });
  for (let i = 0; i < 9; i++) await approveOne(t);
  // Пришло сообщение, черновик остался без внимания, потом пришло ещё одно: первый закрылся сам.
  await t.guestSays('одно');
  await t.business.flush();
  await t.guestSays('другое');
  await t.business.flush();
  const id = t.store.pendingDrafts().at(-1)!.id;
  await t.ownerPresses(`d:send:${id}`);
  assert.equal(suggestions(t).length, 1, 'девять + десятый после автозакрытого: серия не прервана');
});
