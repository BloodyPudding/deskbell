import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeAsk, parseModelId, stripThinking } from '../src/llm.ts';

const ok = (content: string) => new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
const req = { system: 's', user: 'u' };
const noSleep = async () => {};

test('parseModelId делит по первому двоеточию', () => {
  assert.deepEqual(parseModelId('openrouter:google/gemma:free'), { provider: 'openrouter', model: 'google/gemma:free' });
  assert.throws(() => parseModelId('без-провайдера'));
});

test('stripThinking убирает размышления', () => {
  assert.equal(stripThinking('<think>думаю</think>ответ'), 'ответ');
  assert.equal(stripThinking('<think>оборвалось'), '');
});

test('на ошибку берётся следующая модель', async () => {
  const urls: string[] = [];
  const ask = makeAsk({
    models: ['openrouter:a', 'gemini:b'],
    keys: { openrouter: 'k1', gemini: 'k2' },
    sleep: noSleep,
    fetchFn: (async (url: string) => {
      urls.push(url);
      return urls.length === 1 ? new Response('overloaded', { status: 503 }) : ok('привет');
    }) as typeof fetch,
  });
  const res = await ask(req);
  assert.equal(res?.text, 'привет');
  assert.equal(res?.model, 'gemini:b');
  assert.match(urls[1] ?? '', /generativelanguage/);
});

test('модель без ключа пропускается, а ollama работает без ключа', async () => {
  const ask = makeAsk({ models: ['openrouter:a', 'ollama:llama'], keys: {}, sleep: noSleep, fetchFn: (async () => ok('да')) as typeof fetch });
  assert.equal((await ask(req))?.model, 'ollama:llama');
});

test('ответ, не прошедший проверку, отбрасывается', async () => {
  let n = 0;
  const ask = makeAsk({
    models: ['ollama:a', 'ollama:b'],
    keys: {},
    sleep: noSleep,
    fetchFn: (async () => ok(++n === 1 ? 'не json' : '{"x":1}')) as typeof fetch,
  });
  const res = await ask({ ...req, validate: (t) => (t.startsWith('{') ? null : 'не json') });
  assert.equal(res?.model, 'ollama:b');
});

test('вся цепочка не ответила — null, после нескольких кругов', async () => {
  let calls = 0;
  const ask = makeAsk({ models: ['ollama:a'], keys: {}, laps: 3, sleep: noSleep, fetchFn: (async () => (calls++, new Response('x', { status: 500 }))) as typeof fetch });
  assert.equal(await ask(req), null);
  assert.equal(calls, 3);
});

test('anthropic ходит в свой API', async () => {
  let seen: { url: string; headers: Record<string, string> } | undefined;
  const ask = makeAsk({
    models: ['anthropic:claude-x'],
    keys: { anthropic: 'sk' },
    sleep: noSleep,
    fetchFn: (async (url: string, init: RequestInit) => {
      seen = { url, headers: init.headers as Record<string, string> };
      return new Response(JSON.stringify({ content: [{ type: 'text', text: 'готово' }] }), { status: 200 });
    }) as typeof fetch,
  });
  assert.equal((await ask(req))?.text, 'готово');
  assert.match(seen?.url ?? '', /api\.anthropic\.com/);
  assert.equal(seen?.headers['x-api-key'], 'sk');
});

test('общий срок запроса обрывает цепочку, не дожидаясь всех моделей', async () => {
  let calls = 0;
  let clock = 0;
  const realNow = Date.now;
  Date.now = () => clock;
  try {
    const ask = makeAsk({
      models: ['ollama:a', 'ollama:b', 'ollama:c'],
      keys: {},
      deadlineMs: 50_000,
      sleep: async () => {},
      fetchFn: (async () => {
        calls++;
        clock += 30_000; // каждая попытка «длится» 30 секунд
        return new Response('x', { status: 503 });
      }) as typeof fetch,
    });
    assert.equal(await ask({ system: 's', user: 'u' }), null);
    assert.equal(calls, 2, 'на третью модель срока уже нет');
  } finally {
    Date.now = realNow;
  }
});

test('модель, отказавшая по лимиту, на время пропускается', async () => {
  const hits: string[] = [];
  const ask = makeAsk({
    models: ['openrouter:a', 'gemini:b'],
    keys: { openrouter: 'k1', gemini: 'k2' },
    sleep: noSleep,
    fetchFn: (async (url: string) => {
      hits.push(url.includes('openrouter') ? 'a' : 'b');
      return url.includes('openrouter') ? new Response('quota', { status: 429 }) : ok('привет');
    }) as typeof fetch,
  });
  await ask(req);
  await ask(req);
  assert.deepEqual(hits, ['a', 'b', 'b']);
});
