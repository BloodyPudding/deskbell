import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getTakeoverHours, takeoverActive } from '../src/app.ts';
import { GUEST, NOW, buttons, decision, edits, lastScreen, setup } from './helpers.ts';

const reply = (text = 'Здравствуйте!') => decision({ action: 'reply', reply: text });

test('часы уступки: по умолчанию из .env, выбор в меню главнее, мусор игнорируется', () => {
  const t = setup({ overrides: { takeoverHours: 2 } });
  assert.equal(getTakeoverHours(t.deps), 2);
  t.store.set('takeover_hours', '0.5');
  assert.equal(getTakeoverHours(t.deps), 0.5);
  t.store.set('takeover_hours', '0');
  assert.equal(getTakeoverHours(t.deps), 0);
  t.store.set('takeover_hours', 'много');
  assert.equal(getTakeoverHours(t.deps), 2);
  t.store.set('takeover_hours', '500');
  assert.equal(getTakeoverHours(t.deps), 2);
});

test('экран «Уступка»: текущее значение отмечено точкой, кнопки меняют его', async () => {
  const t = setup({ overrides: { takeoverHours: 2 } });
  await t.ownerPresses('n:yield');
  assert.match(lastScreen(t), /Сейчас: 2 ч/);
  const labels = () => buttons(edits(t).at(-1)!.payload).map((b) => b.text);
  assert.deepEqual(labels().slice(0, 4), ['Выкл', '30 мин', '• 2 ч', '6 ч']);
  await t.ownerPresses('n:yield:m30');
  assert.equal(getTakeoverHours(t.deps), 0.5);
  assert.match(lastScreen(t), /Сейчас: 30 мин/);
  await t.ownerPresses('n:yield:off');
  assert.equal(getTakeoverHours(t.deps), 0);
  assert.match(lastScreen(t), /Сейчас: выключена/);
  assert.ok(labels().includes('• Выкл'));
});

test('панель чата показывает, до какого часа бот уступил, и кнопку «Вернуть бота»', async () => {
  const t = setup({ overrides: { takeoverHours: 2 } });
  await t.guestSays('привет');
  await t.business.flush();
  await t.ownerSays(`/start bizChat${GUEST}`);
  assert.doesNotMatch(lastScreen(t), /уступил/);

  await t.ownerWritesInGuestChat('сейчас отвечу сам');
  await t.ownerSays(`/start bizChat${GUEST}`);
  assert.match(lastScreen(t), /Бот уступил тебе до 16:05/); // 14:05 по Москве + 2 часа
  const sent = t.sentTo(1).at(-1)!.payload;
  assert.ok(buttons(sent).some((b) => b.callback_data === `c:resume:${GUEST}`));
});

test('«Вернуть бота» снимает уступку в этом чате, и бот снова отвечает', async () => {
  const t = setup({ overrides: { takeoverHours: 2 }, answers: [reply('Я на связи.')] });
  await t.ownerWritesInGuestChat('сейчас отвечу сам');
  await t.guestSays('ты тут?');
  await t.business.flush();
  assert.equal(t.asked.length, 0, 'пока уступка идёт, бот молчит');

  await t.ownerPresses(`c:resume:${GUEST}`);
  assert.equal(takeoverActive(t.deps, String(GUEST)), false);
  assert.doesNotMatch(lastScreen(t), /уступил/);
  assert.ok(!buttons(edits(t).at(-1)!.payload).some((b) => b.callback_data.startsWith('c:resume')));

  await t.guestSays('так ты тут?');
  await t.business.flush();
  assert.equal(t.asked.length, 1);
  assert.equal(t.sentTo(GUEST).at(-1)?.payload.text, 'Я на связи.');
});

test('уступка выключена: после твоего сообщения бот продолжает отвечать', async () => {
  const t = setup({ answers: [reply()] });
  await t.ownerPresses('n:yield:off');
  await t.ownerWritesInGuestChat('сейчас отвечу');
  await t.guestSays('ну как?');
  await t.business.flush();
  assert.equal(t.asked.length, 1);
  assert.equal(t.sentTo(GUEST).length, 1);
});

test('уступка выключена, но ответ, который бот готовил в момент твоего сообщения, отменяется', async () => {
  const t = setup({ answers: [reply()] });
  await t.ownerPresses('n:yield:off');
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const realAsk = t.deps.ask;
  t.deps.ask = async (req) => {
    await gate;
    return realAsk(req);
  };
  await t.guestSays('привет');
  const done = t.business.flush();
  await new Promise((r) => setImmediate(r));
  await t.ownerWritesInGuestChat('я сам отвечу');
  release();
  await done;
  assert.equal(t.sentTo(GUEST).length, 0);
});

test('уступка на 30 минут кончается сама', async () => {
  let clock = NOW.getTime();
  const t = setup({ now: () => new Date(clock), answers: [reply()] });
  await t.ownerPresses('n:yield:m30');
  await t.ownerWritesInGuestChat('сейчас отвечу');

  clock += 10 * 60_000;
  await t.guestSays('ну?');
  await t.business.flush();
  assert.equal(t.asked.length, 0, 'через 10 минут бот ещё уступает');

  clock += 21 * 60_000;
  await t.guestSays('так что?');
  await t.business.flush();
  assert.equal(t.asked.length, 1, 'через 31 минуту уступка кончилась');
});

test('журнал объясняет, что бот уступил, и как вернуть', async () => {
  const t = setup();
  await t.ownerWritesInGuestChat('сам отвечу');
  await t.guestSays('привет');
  await t.business.flush();
  await t.ownerPresses('n:log');
  assert.match(lastScreen(t), /✋ уступил тебе/);
  assert.match(lastScreen(t), /вернуть: панель чата/);
});
