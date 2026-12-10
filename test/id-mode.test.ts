import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createIdBot } from '../src/id-mode.ts';

function setupIdBot() {
  const bot = createIdBot('123:test');
  bot.botInfo = { id: 99, is_bot: true, first_name: 'Deskbell', username: 'deskbell_test_bot', can_join_groups: false, can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: true, has_main_web_app: false } as never;
  const calls: { method: string; payload: Record<string, unknown> }[] = [];
  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload: payload as Record<string, unknown> });
    return { ok: true, result: { message_id: 1, date: 1, chat: { id: 1, type: 'private' } } } as never;
  });
  return { bot, calls };
}

test('режим подсказки отвечает человеку его собственным id', async () => {
  const { bot, calls } = setupIdBot();
  await bot.handleUpdate({ update_id: 1, message: { message_id: 1, date: 1, chat: { id: 4242, type: 'private' }, from: { id: 4242, is_bot: false, first_name: 'Аня' }, text: 'привет' } } as never);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.payload.chat_id, 4242);
  assert.match(String(calls[0]?.payload.text), /Твой числовой id: 4242/);
  assert.match(String(calls[0]?.payload.text), /OWNER_ID=4242/);
});

test('в группах режим подсказки молчит', async () => {
  const { bot, calls } = setupIdBot();
  await bot.handleUpdate({ update_id: 2, message: { message_id: 1, date: 1, chat: { id: -100, type: 'group', title: 'Чат' }, from: { id: 7, is_bot: false, first_name: 'Аня' }, text: 'привет' } } as never);
  assert.equal(calls.length, 0);
});
