import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cut, describeNow, inQuietHours, inventedClaims, leaksPrompt, normalizeWindow, parseUntil, parseWindow, splitBurst } from '../src/checks.ts';

test('cut не рвёт эмодзи', () => {
  assert.equal(cut('ab😀cd', 3), 'ab');
  assert.equal(cut('abc', 5), 'abc');
});

test('inventedClaims: числа, которых не было, ловятся', () => {
  assert.deepEqual(inventedClaims('Это будет стоить 5000 рублей', 'сколько это стоит?'), ['5000']);
  assert.deepEqual(inventedClaims('Встретимся в 15:30', 'давай встретимся'), ['15:30']);
});

test('inventedClaims: то, что назвал собеседник или есть в заметках, выдумкой не считается', () => {
  assert.deepEqual(inventedClaims('Да, в 15:30 удобно', 'давай в 15:30?'), []);
  assert.deepEqual(inventedClaims('Приём с 10 до 12', 'когда приём?\n- приём с 10 до 12 по вторникам'), []);
  assert.deepEqual(inventedClaims('Цена 1 500 руб', '- цена 1500 руб'), []);
});

test('inventedClaims: малые числа без смысла времени и денег не мешают', () => {
  assert.deepEqual(inventedClaims('Передам два вопроса, 1 и 2', 'вопросы'), []);
  assert.deepEqual(inventedClaims('Он освободится в 5 вечера', 'когда?'), ['5']);
});

test('inventedClaims: ссылки, упоминания и дни недели', () => {
  assert.deepEqual(inventedClaims('Смотрите https://example.com/x', 'где посмотреть'), ['https://example.com/x']);
  assert.deepEqual(inventedClaims('Напишите @someone_else', 'контакт?'), ['@someone_else']);
  assert.deepEqual(inventedClaims('Он свободен во вторник', 'ты свободен?'), ['вторник']);
  assert.deepEqual(inventedClaims('Во вторник подойдёт', 'может во вторник?'), []);
});

test('leaksPrompt находит куски инструкций, а короткие строки пропускает', () => {
  const instructions = 'Ты — личный секретарь владельца аккаунта.\nкороткая строка';
  assert.equal(leaksPrompt('Конечно! Ты — личный секретарь владельца аккаунта. Так вот', instructions), true);
  assert.equal(leaksPrompt('короткая строка', instructions), false);
});

test('parseWindow и inQuietHours, в том числе через полночь', () => {
  assert.deepEqual(parseWindow('23:00-08:00'), { from: 1380, to: 480 });
  assert.equal(parseWindow('25:00-08:00'), null);
  assert.equal(parseWindow('вечером'), null);
  // 2026-12-10 22:30 UTC = 01:30 по Москве (UTC+3)
  const night = new Date('2026-12-10T22:30:00Z');
  const day = new Date('2026-12-10T09:00:00Z');
  assert.equal(inQuietHours('23:00-08:00', night, 'Europe/Moscow'), true);
  assert.equal(inQuietHours('23:00-08:00', day, 'Europe/Moscow'), false);
  assert.equal(inQuietHours('12:00-14:00', new Date('2026-12-10T10:00:00Z'), 'Europe/Moscow'), true);
  assert.equal(inQuietHours(undefined, night, 'Europe/Moscow'), false);
});

test('describeNow называет день недели и время в нужном поясе', () => {
  const s = describeNow(new Date('2026-12-10T11:05:00Z'), 'Europe/Moscow');
  assert.match(s, /четверг/);
  assert.match(s, /14:05/);
});

test('parseUntil: статус «до HH:MM»', () => {
  const now = new Date('2026-12-10T11:00:00Z'); // 14:00 МСК
  const r = parseUntil('на встрече до 18:30', now, 'Europe/Moscow');
  assert.equal(r.text, 'на встрече');
  assert.equal(r.until, new Date('2026-12-10T15:30:00Z').getTime());
  // Время уже прошло — значит, завтра.
  const next = parseUntil('сплю до 09:00', now, 'Europe/Moscow');
  assert.equal(next.until, new Date('2026-12-11T06:00:00Z').getTime());
  assert.deepEqual(parseUntil('в отпуске', now, 'Europe/Moscow'), { text: 'в отпуске' });
});

test('splitBurst: не больше трёх сообщений', () => {
  assert.deepEqual(splitBurst('Привет!\n\nПередам.'), ['Привет!', 'Передам.']);
  assert.deepEqual(splitBurst('а\n\nб\n\nв\n\nг'), ['а', 'б', 'в\n\nг']);
});

test('normalizeWindow понимает разные записи тихих часов', () => {
  assert.equal(normalizeWindow('23:00-08:00'), '23:00-08:00');
  assert.equal(normalizeWindow('23-8'), '23:00-08:00');
  assert.equal(normalizeWindow('с 22 до 7'), '22:00-07:00');
  assert.equal(normalizeWindow('23:30 – 08:15'), '23:30-08:15');
  assert.equal(normalizeWindow('0.00-9.00'), '00:00-09:00');
  assert.equal(normalizeWindow('вечером'), null);
  assert.equal(normalizeWindow('25-8'), null);
  assert.equal(normalizeWindow('23:00'), null);
});
