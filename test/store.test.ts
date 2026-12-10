import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.ts';

test('история возвращается от старых к новым и ограничена', () => {
  const s = new Store();
  for (let i = 1; i <= 5; i++) s.addMessage('c', i % 2 ? 'them' : 'bot', `m${i}`, i);
  assert.deepEqual(s.history('c', 3).map((m) => m.text), ['m3', 'm4', 'm5']);
  assert.deepEqual(s.history('other'), []);
});

test('prune удаляет старое и не трогает ждущие черновики', () => {
  const s = new Store();
  s.addMessage('c', 'them', 'old', 10);
  s.addMessage('c', 'them', 'new', 100);
  const old = s.addDraft({ chatKey: 'c', chatId: 1, connId: 'x', label: 'л', incoming: 'i', reply: 'r', reason: 'p' }, 10);
  const done = s.addDraft({ chatKey: 'c', chatId: 1, connId: 'x', label: 'л', incoming: 'i', reply: 'r', reason: 'p' }, 10);
  s.setDraftStatus(done, 'sent');
  assert.equal(s.prune(50), 1);
  assert.deepEqual(s.history('c').map((m) => m.text), ['new']);
  assert.equal(s.getDraft(old)?.status, 'pending');
  assert.equal(s.getDraft(done), undefined);
});

test('счётчик автоответов за период', () => {
  const s = new Store();
  s.addMessage('c', 'bot', 'a', 100);
  s.addMessage('c', 'bot', 'b', 200);
  s.addMessage('c', 'them', 'c', 200);
  s.addMessage('d', 'bot', 'x', 200);
  assert.equal(s.countBotSince('c', 150), 1);
  assert.deepEqual(s.countsSince(0), { them: 1, bot: 3, owner: 0 });
});

test('kv: запись, чтение, удаление, удаление по префиксу', () => {
  const s = new Store();
  s.set('chat:1:mode', 'off');
  s.set('chat:2:mode', 'draft');
  s.set('mode', 'auto');
  assert.equal(s.get('chat:1:mode'), 'off');
  assert.equal(s.delPrefix('chat:'), 2);
  assert.equal(s.get('chat:2:mode'), undefined);
  assert.equal(s.get('mode'), 'auto');
});

test('заметки: открытые и закрытые', () => {
  const s = new Store();
  s.addNote('c', 'Аня', 'просит перезвонить', 1);
  assert.equal(s.openNotes().length, 1);
  assert.equal(s.closeNotes(), 1);
  assert.equal(s.openNotes().length, 0);
});
