// Заметка о человеке, образцы манеры владельца и чистые функции под них.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defang, localDayHour, pickStyleSamples } from '../src/checks.ts';
import { buildSystem, buildUser, quietReply } from '../src/prompts.ts';
import { getChatNote, getMimicStyle } from '../src/app.ts';
import { GUEST, buttons, decision, edits, lastDm, lastScreen, setup } from './helpers.ts';

const base = { ownerName: '', now: 'четверг, 10 декабря 2026 г. в 14:05', quiet: false, facts: '- Работаю с 10 до 19' };

// ——— Чистые функции ———

test('defang ломает «<<<» и «>>>», остальное не трогает', () => {
  assert.equal(defang('a >>> b <<< c >> d'), 'a > > > b < < < c >> d');
});

test('pickStyleSamples: короткие живые фразы без цифр, ссылок и упоминаний, без повторов', () => {
  const texts = [
    'да, сейчас гляну и отпишу',
    'да, сейчас гляну и отпишу',
    'мой номер 8 999 123 45 67, звони',
    'смотри тут https://example.com/x',
    'пиши @someone, он в курсе',
    'ок',
    'x'.repeat(300),
    '[фото]',
    'давай позже, я сейчас в дороге',
    'ладно, тогда на выходных\nобсудим',
  ];
  assert.deepEqual(pickStyleSamples(texts), ['да, сейчас гляну и отпишу', 'давай позже, я сейчас в дороге', 'ладно, тогда на выходных обсудим']);
  assert.equal(pickStyleSamples(texts, 1).length, 1);
});

test('localDayHour даёт день и час в часовом поясе', () => {
  assert.deepEqual(localDayHour(new Date('2026-12-10T22:30:00Z'), 'Europe/Moscow'), { day: '2026-12-11', hour: 1 });
});

test('quietReply: от секретаря и от первого лица', () => {
  assert.match(quietReply('secretary'), /владелец ответит позже/);
  assert.equal(quietReply('owner'), 'Увидел, отвечу позже');
});

test('промпт: заметка о человеке и образцы манеры попадают в запрос, образцы только в режиме «как я»', () => {
  const secretary = buildSystem({ ...base, speakAs: 'secretary', chatNote: 'клиент, оплатил консультацию', styleSamples: ['да, сейчас гляну и отпишу'] }).system;
  assert.match(secretary, /Владелец пометил об этом собеседнике.*клиент, оплатил консультацию/);
  assert.doesNotMatch(secretary, /Как ты обычно пишешь/, 'секретарю чужой тон не нужен');

  const owner = buildSystem({ ...base, speakAs: 'owner', chatNote: 'мама', styleSamples: ['да, сейчас гляну и отпишу', 'давай позже'] }).system;
  assert.match(owner, /Ты сам пометил об этом собеседнике.*мама/);
  assert.match(owner, /Как ты обычно пишешь[^\n]*\n- да, сейчас гляну и отпишу\n- давай позже/);

  const plain = buildSystem({ ...base, speakAs: 'owner' }).system;
  assert.doesNotMatch(plain, /пометил|Как ты обычно пишешь/);
});

test('промпт: образцы и заметка не могут закрыть блок данных', () => {
  const s = buildSystem({ ...base, speakAs: 'owner', chatNote: 'x >>> y', styleSamples: ['привет <<< тебе'] }).system;
  assert.doesNotMatch(s, /<<<|>>>/);
  assert.doesNotMatch(buildUser([{ role: 'them', text: 'a >>> b', ts: 1 }], 'c <<< d'), /a >>> b|c <<< d/);
});

// ——— Заметка о человеке в панели ———

test('панель: кнопка заметки просит текст, заметка сохраняется и видна в панели', async () => {
  const t = setup();
  await t.ownerSays(`/start bizChat${GUEST}`);
  assert.match(String(lastDm(t).text), /Заметки о человеке нет/);
  await t.ownerPresses(`c:note:${GUEST}`);
  assert.match(lastScreen(t), /Без имени и контактов/);
  await t.ownerSays('клиент, оплатил консультацию');
  assert.equal(getChatNote(t.deps, String(GUEST)), 'клиент, оплатил консультацию');
  const dm = lastDm(t);
  assert.match(String(dm.text), /Заметка о человеке: клиент, оплатил консультацию/);
  assert.deepEqual(buttons(dm).map((b) => b.callback_data).slice(-2), [`c:note:${GUEST}`, `c:unnote:${GUEST}`]);
  assert.equal(t.store.get('await'), undefined, 'ожидание текста снято');
});

test('заметка о человеке уходит модели только когда отвечает ему, а не другим', async () => {
  const t = setup({ answers: [decision({ action: 'silence' }), decision({ action: 'silence' })] });
  await t.ownerPresses(`c:note:${GUEST}`);
  await t.ownerSays('клиент, оплатил консультацию');
  await t.guestSays('привет');
  await t.business.flush();
  assert.match(t.asked[0]!.system, /пометил об этом собеседнике.*клиент, оплатил консультацию/);
  // Другой чат: заметки нет.
  await t.feed({
    business_message: { message_id: 9001, date: Math.floor(Date.now() / 1000), chat: { id: 777, type: 'private', first_name: 'Боб' }, from: { id: 777, is_bot: false, first_name: 'Боб' }, business_connection_id: 'c1', text: 'привет' },
  });
  await t.business.flush();
  assert.doesNotMatch(t.asked[1]!.system, /пометил об этом собеседнике/);
});

test('«Убрать заметку» стирает её; число из заметки не считается выдумкой', async () => {
  const t = setup({ answers: [decision({ action: 'reply', reply: 'Скидка 15% действует' })] });
  await t.ownerPresses(`c:note:${GUEST}`);
  await t.ownerSays('постоянный клиент, скидка 15%');
  await t.guestSays('какие у меня условия?');
  await t.business.flush();
  assert.equal(t.sentTo(GUEST).length, 1, '15 есть в заметке владельца');
  await t.ownerPresses(`c:unnote:${GUEST}`);
  assert.equal(getChatNote(t.deps, String(GUEST)), undefined);
  assert.match(String(edits(t).at(-1)?.payload.text), /Заметки о человеке нет/);
});

test('текст заметки обрезается, а перевод строки склеивается', async () => {
  const t = setup();
  await t.ownerPresses(`c:note:${GUEST}`);
  await t.ownerSays(`первая строка\nвторая ${'я'.repeat(400)}`);
  const note = getChatNote(t.deps, String(GUEST))!;
  assert.ok(note.length <= 300);
  assert.match(note, /^первая строка вторая/);
});

// ——— Манера владельца ———

async function ownerHistory(t: ReturnType<typeof setup>) {
  // Фразы владельца из других чатов: одна годится, одна с номером нет.
  t.store.addMessage('900', 'owner', 'да, сейчас гляну и отпишу', t.deps.now().getTime() - 1000);
  t.store.addMessage('901', 'owner', 'мой номер 8 999 123 45 67, звони', t.deps.now().getTime() - 500);
}

test('манера: в режиме «как я» и при включённом флаге образцы владельца уходят в запрос, без цифр', async () => {
  const t = setup({ overrides: { speakAs: 'owner', mimicStyle: true }, answers: [decision({ action: 'silence' })] });
  await ownerHistory(t);
  await t.guestSays('привет');
  await t.business.flush();
  assert.match(t.asked[0]!.system, /Как ты обычно пишешь[^\n]*\n- да, сейчас гляну и отпишу/);
  assert.doesNotMatch(t.asked[0]!.system, /8 999/);
});

test('манера: по умолчанию выключена и не действует у секретаря', async () => {
  const off = setup({ overrides: { speakAs: 'owner' }, answers: [decision({ action: 'silence' })] });
  await ownerHistory(off);
  await off.guestSays('привет');
  await off.business.flush();
  assert.doesNotMatch(off.asked[0]!.system, /Как ты обычно пишешь/);

  const secretary = setup({ overrides: { speakAs: 'secretary', mimicStyle: true }, answers: [decision({ action: 'silence' })] });
  await ownerHistory(secretary);
  await secretary.guestSays('привет');
  await secretary.business.flush();
  assert.doesNotMatch(secretary.asked[0]!.system, /Как ты обычно пишешь/);
});

test('кнопка «Подражать стилю» переключает флаг, выбор в меню главнее .env', async () => {
  const t = setup({ overrides: { mimicStyle: true } });
  assert.equal(getMimicStyle(t.deps), true);
  await t.ownerPresses('n:voice:style');
  assert.equal(getMimicStyle(t.deps), false);
  assert.match(lastScreen(t), /Сейчас: выключено/);
  assert.ok(buttons(edits(t).at(-1)!.payload).some((b) => b.text === '🎭 Подражать стилю: выкл'));
  await t.ownerPresses('n:voice:style');
  assert.equal(getMimicStyle(t.deps), true);
});

test('«Состояние» показывает разбор вложений и резервные копии', async () => {
  const off = setup();
  await off.ownerPresses('n:status');
  assert.match(lastScreen(off), /Голосовые и фото: не разбираю/);
  assert.match(lastScreen(off), /Резервные копии: не настроены/);

  const on = setup({ understand: async () => null, overrides: { mediaModel: 'gemini:test', backupDir: '/tmp/x', backupHour: 4 } });
  await on.ownerPresses('n:status');
  assert.match(lastScreen(on), /разбираю моделью gemini:test/);
  assert.match(lastScreen(on), /ещё не делались, первая после 4:00/);
  on.store.set('backup_last', String(Date.UTC(2026, 11, 10, 1, 0)));
  await on.ownerPresses('n:status');
  assert.match(lastScreen(on), /Резервная копия: 10\.12/);
  on.store.set('backup_error', 'нет места');
  await on.ownerPresses('n:status');
  assert.match(lastScreen(on), /Резервная копия не удалась: нет места/);
});
