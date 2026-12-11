import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getBusy, getQuiet, getSpeakAs, globalMode } from '../src/app.ts';
import { OWNER, buttons, decision, edits, lastDm, lastScreen, setup } from './helpers.ts';

test('/start открывает меню со всеми разделами кнопками', async () => {
  const t = setup();
  await t.ownerSays('/start');
  const dm = lastDm(t);
  assert.doesNotMatch(String(dm.text), /Deskbell/);
  assert.match(String(dm.text), /Режим:/);
  assert.deepEqual(buttons(dm).map((b) => b.callback_data), ['n:mode', 'n:busy', 'n:facts', 'n:inbox', 'n:drafts', 'n:digest', 'n:voice', 'n:quiet', 'n:models', 'n:status', 'n:log', 'n:yield', 'n:chats']);
});

test('на кнопках меню видно, сколько черновиков и просьб ждёт', async () => {
  const t = setup({ answers: [decision({ action: 'hold', reply: 'Передам.', reason: 'x', relay: 'просит позвонить' })] });
  await t.guestSays('позвони мне');
  await t.business.flush();
  await t.ownerSays('/start');
  const labels = buttons(lastDm(t)).map((b) => b.text);
  assert.ok(labels.includes('📝 Черновики (1)'));
  assert.ok(labels.includes('📬 Передать (1)'));
});

test('режим меняется кнопками и отмечается точкой', async () => {
  const t = setup({ overrides: { defaultMode: 'auto' } });
  await t.ownerPresses('n:mode');
  await t.ownerPresses('n:mode:draft');
  assert.equal(globalMode(t.deps), 'draft');
  const marks = buttons(edits(t).at(-1)!.payload).map((b) => b.text);
  assert.ok(marks.some((m) => m.startsWith('• 📝')));
  await t.ownerPresses('n:mode:off');
  assert.equal(globalMode(t.deps), 'off');
  await t.ownerPresses('n:mode:auto');
  assert.equal(globalMode(t.deps), 'auto');
});

test('статус: кнопка просит текст, время окончания разбирается, «Снять» убирает', async () => {
  const t = setup();
  await t.ownerPresses('n:busy:set');
  assert.match(lastScreen(t), /чем ты занят/);
  await t.ownerSays('на встрече до 18:30');
  assert.equal(getBusy(t.deps), 'на встрече');
  assert.match(String(lastDm(t).text), /Запомнил: на встрече \(до 18:30\)/);
  await t.ownerPresses('n:busy');
  assert.match(lastScreen(t), /Сейчас: на встрече/);
  await t.ownerPresses('n:busy:clear');
  assert.equal(getBusy(t.deps), undefined);
});

test('заметки: кнопка «Добавить» просит текст и пишет его в файл', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dz-'));
  const factsPath = join(dir, 'facts.md');
  const t = setup({ overrides: { factsPath } });
  await t.ownerPresses('n:facts');
  assert.match(lastScreen(t), /Пока пусто/);
  await t.ownerPresses('n:facts:add');
  await t.ownerSays('Работаю с 10 до 19 по будням');
  assert.equal(readFileSync(factsPath, 'utf8'), '- Работаю с 10 до 19 по будням\n');
});

test('«Передать»: список и «Всё прочитано»', async () => {
  const t = setup({ answers: [decision({ action: 'reply', reply: 'Передам.', relay: 'просит перезвонить' })] });
  await t.guestSays('передай, пусть перезвонит');
  await t.business.flush();
  await t.ownerPresses('n:inbox');
  assert.match(lastScreen(t), /Аня: просит перезвонить/);
  await t.ownerPresses('n:inbox:done');
  assert.match(lastScreen(t), /Передавать нечего/);
  assert.equal(t.store.openNotes().length, 0);
});

test('кнопка «Черновики» присылает каждый ждущий черновик с кнопками', async () => {
  const t = setup({ answers: [decision({ action: 'hold', reply: 'Передам.', reason: 'проверка' })] });
  await t.guestSays('привет');
  await t.business.flush();
  const before = t.sentTo(OWNER).length;
  await t.ownerPresses('n:drafts');
  const sent = t.sentTo(OWNER);
  assert.equal(sent.length, before + 1);
  assert.ok(buttons(sent.at(-1)!.payload).some((b) => b.callback_data.startsWith('d:send:')));
});

test('сводка, состояние и возврат в меню', async () => {
  const t = setup({ overrides: { models: ['gemini:a'] } });
  await t.ownerPresses('n:digest');
  assert.match(lastScreen(t), /За последние сутки/);
  await t.ownerPresses('n:status');
  assert.match(lastScreen(t), /Модели по порядку:\n {2}1\. gemini:a/);
  assert.ok(buttons(edits(t).at(-1)!.payload).some((b) => b.callback_data.startsWith('m:test')));
  await t.ownerPresses('n:main');
  assert.match(lastScreen(t), /Режим:/);
});

test('текст без вопроса от бота и старые команды ведут в меню, а не молчат', async () => {
  const t = setup();
  for (const text of ['привет', '/mode draft', '/models']) {
    await t.ownerSays(text);
    assert.match(String(lastDm(t).text), /Управление кнопками/);
    assert.ok(buttons(lastDm(t)).length > 0);
  }
  assert.equal(globalMode(t.deps), 'auto', 'старая команда /mode ничего не меняет');
});

test('«Как говорю»: переключение между секретарём и «как я», отметка точкой и подпись в меню', async () => {
  const t = setup({ overrides: { speakAs: 'secretary' } });
  await t.ownerPresses('n:voice');
  assert.match(lastScreen(t), /Сейчас: секретарь/);
  await t.ownerPresses('n:voice:owner');
  assert.equal(getSpeakAs(t.deps), 'owner');
  assert.ok(buttons(edits(t).at(-1)!.payload).some((b) => b.text.startsWith('• 🙋')));
  await t.ownerSays('/start');
  assert.match(String(lastDm(t).text), /Говорю: от твоего имени/);
  await t.ownerPresses('n:voice:secretary');
  assert.equal(getSpeakAs(t.deps), 'secretary');
});

test('выбранная кнопкой манера действует на следующее сообщение без перезапуска', async () => {
  const t = setup({
    overrides: { speakAs: 'secretary' },
    answers: [decision({ action: 'reply', reply: 'Привет!' }), decision({ action: 'reply', reply: 'Привет!' })],
  });
  await t.guestSays('привет');
  await t.business.flush();
  await t.ownerPresses('n:voice:owner');
  await t.guestSays('как дела?');
  await t.business.flush();
  assert.match(t.asked[0]!.system, /личный секретарь/);
  assert.doesNotMatch(t.asked[1]!.system, /личный секретарь/);
  assert.match(t.asked[1]!.system, /от первого лица/);
});

test('журнал пуст, пока бот ничего не обрабатывал, и подсказывает, что проверить', async () => {
  const t = setup();
  await t.ownerPresses('n:log');
  assert.match(lastScreen(t), /Журнал пуст/);
  assert.match(lastScreen(t), /Чат-боты/);
});

test('журнал показывает решение, модель и причину, но не текст сообщения', async () => {
  const t = setup({
    answers: [decision({ action: 'silence', reason: 'обрывок слова, ответа не требует' }), decision({ action: 'hold', reply: 'Передам.', reason: 'вопрос про время' }), 'не json', 'тоже не json'],
  });
  await t.guestSays('Тебе');
  await t.business.flush();
  await t.guestSays('когда созвонимся?');
  await t.business.flush();
  await t.ownerPresses('n:log');
  const text = lastScreen(t);
  assert.match(text, /Аня/);
  assert.match(text, /🤫 промолчал · model\n {3}обрывок слова/);
  assert.match(text, /📝 принёс черновик · model\n {3}вопрос про время/);
  assert.doesNotMatch(text, /Тебе|созвонимся/);
});

test('журнал отмечает, что модели не ответили и что владелец уступил чат', async () => {
  const t = setup({ answers: [] });
  await t.guestSays('привет');
  await t.business.flush();
  await t.ownerWritesInGuestChat('сам отвечу');
  await t.guestSays('ну?');
  await t.business.flush();
  await t.ownerPresses('n:log');
  const text = lastScreen(t);
  assert.match(text, /😕 не смог: модели не ответили/);
  assert.match(text, /✋ уступил тебе/);
});

// ——— Тихие часы из меню ———

test('тихие часы: экран показывает «выключены», пока их не задали', async () => {
  const t = setup();
  await t.ownerPresses('n:quiet');
  assert.match(lastScreen(t), /Сейчас: выключены/);
  const data = buttons(edits(t).at(-1)!.payload).map((b) => b.callback_data);
  assert.deepEqual(data, ['n:quiet:p1', 'n:quiet:p2', 'n:quiet:p3', 'n:quiet:set', 'n:quiet:off', 'n:main']);
});

test('тихие часы: готовый вариант выбирается кнопкой и отмечается точкой', async () => {
  const t = setup();
  await t.ownerPresses('n:quiet:p2');
  assert.equal(getQuiet(t.deps), '23:00-08:00');
  assert.match(lastScreen(t), /Сейчас: 23:00-08:00/);
  assert.ok(buttons(edits(t).at(-1)!.payload).some((b) => b.text === '• 23:00–08:00'));
});

test('тихие часы: своё время вводится текстом, мусор переспрашивается', async () => {
  const t = setup();
  await t.ownerPresses('n:quiet:set');
  await t.ownerSays('вечером');
  assert.match(String(lastDm(t).text), /Не разобрал/);
  assert.equal(getQuiet(t.deps), undefined);
  await t.ownerSays('с 22 до 7');
  assert.equal(getQuiet(t.deps), '22:00-07:00');
  assert.match(String(lastDm(t).text), /Тихие часы: 22:00-07:00/);
});

test('тихие часы: «Выключить» перебивает значение из .env, а без выбора действует .env', async () => {
  const t = setup({ overrides: { quietHours: '23:00-08:00' } });
  assert.equal(getQuiet(t.deps), '23:00-08:00');
  await t.ownerPresses('n:quiet:off');
  assert.equal(getQuiet(t.deps), undefined);
  assert.match(lastScreen(t), /Сейчас: выключены/);
  await t.ownerPresses('n:quiet:p1');
  assert.equal(getQuiet(t.deps), '22:00-07:00');
});

test('тихие часы из меню действуют на ответ: в промпте ночной режим, уведомление владельцу без звука', async () => {
  const t = setup({ overrides: { defaultMode: 'draft' }, answers: [decision({ action: 'reply', reply: 'Принято.' })] });
  await t.ownerPresses('n:quiet:set');
  await t.ownerSays('13:00-15:00'); // тестовое «сейчас» — 14:05 по Москве
  await t.guestSays('привет');
  await t.business.flush();
  assert.match(t.asked[0]!.system, /по времени владельца/);
  assert.equal(t.sentTo(OWNER).at(-1)!.payload.disable_notification, true);
});

test('в статусе видно тихие часы, заданные в меню', async () => {
  const t = setup();
  await t.ownerPresses('n:quiet:p2');
  await t.ownerPresses('n:status');
  assert.match(lastScreen(t), /Тихие часы: 23:00-08:00/);
});

test('«Подключение и чаты» показывает права и чаты, откуда приходили сообщения, с их режимами', async () => {
  const t = setup({ answers: [decision({ action: 'reply', reply: 'Привет' })] });
  await t.ownerPresses('n:chats');
  assert.match(lastScreen(t), /Пока не видел ни одного подключения/);
  await t.guestSays('привет');
  await t.business.flush();
  await t.ownerPresses('n:chats');
  const text = lastScreen(t);
  assert.match(text, /Подключён к твоему аккаунту/);
  assert.match(text, /Отвечать на сообщения: можно/);
  assert.match(text, /🤖 .* · 10\.12/);
});
