// «Бот жив»: потеря и возвращение связи с Telegram, строки в сводке и в «Состоянии».
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkHealth, healthLines, makeHealth, pollTracker } from '../src/health.ts';
import { digestText } from '../src/digest.ts';
import { NOW, lastScreen, setup } from './helpers.ts';

const MIN = 60_000;

test('связь пропала после трёх минут без удачного опроса, вернулась — один раз с длиной простоя', () => {
  const h = makeHealth(0);
  assert.deepEqual(checkHealth(h, 2 * MIN), {}, 'две минуты ещё не пропажа');
  assert.deepEqual(checkHealth(h, 4 * MIN), { lost: 0 });
  assert.deepEqual(checkHealth(h, 5 * MIN), {}, 'пропажу отмечаем один раз');
  h.lastPoll = 10 * MIN; // опрос снова удался
  assert.deepEqual(checkHealth(h, 10 * MIN + 5_000), { restored: { from: 0, to: 10 * MIN } });
  assert.equal(h.outageSince, undefined);
  assert.deepEqual(checkHealth(h, 11 * MIN), {});
});

test('прослойка отмечает только удачный getUpdates', async () => {
  const h = makeHealth(0);
  const track = pollTracker(h, () => 777);
  await track(async () => ({ ok: true }), 'sendMessage', {});
  assert.equal(h.lastPoll, 0, 'другие методы связь не подтверждают');
  await track(async () => ({ ok: false }), 'getUpdates', {});
  assert.equal(h.lastPoll, 0);
  await track(async () => ({ ok: true }), 'getUpdates', {});
  assert.equal(h.lastPoll, 777);
});

test('строки здоровья: с какого времени работает, сколько раз модели и связь подводили, когда модель отвечала', () => {
  const t = setup();
  t.deps.health = makeHealth(NOW.getTime() - 3_600_000);
  const ts = NOW.getTime() - 1000;
  t.store.addEvent({ ts, chatKey: '1', label: 'Аня', kind: 'reply', model: 'gemini:flash', reason: '' });
  t.store.addEvent({ ts, chatKey: '1', label: 'Аня', kind: 'fail', model: '', reason: '' });
  t.store.addEvent({ ts, chatKey: '', label: 'Telegram', kind: 'network', model: '', reason: '' });
  // Старше суток в счёт не идёт.
  t.store.addEvent({ ts: NOW.getTime() - 3 * 86_400_000, chatKey: '1', label: 'Аня', kind: 'fail', model: '', reason: '' });
  const text = healthLines(t.deps).join('\n');
  assert.match(text, /🟢 Работаю с 10\.12, 13:05/);
  assert.match(text, /ни одна не ответила 1 раз за сутки · последний ответ 10\.12, 14:04 \(flash\)/);
  assert.match(text, /Связь с Telegram пропадала: 1 раз/);
});

test('без слежения (health не задан) строки «работаю с» нет, остальное есть', () => {
  const t = setup();
  const text = healthLines(t.deps).join('\n');
  assert.doesNotMatch(text, /Работаю с/);
  assert.match(text, /ни одна не ответила 0 раз за сутки · последний ответ ещё не было/);
});

test('сводка и «Состояние» показывают здоровье', async () => {
  const t = setup();
  t.deps.health = makeHealth(NOW.getTime());
  assert.match(digestText(t.deps), /🟢 Работаю с/);
  await t.ownerPresses('n:status');
  assert.match(lastScreen(t), /🟢 Работаю с/);
});
