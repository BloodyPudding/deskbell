// Голосовые и фото: выбор файла, обращения к провайдерам (подставной fetch, без сети) и путь через конвейер.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Api } from 'grammy';
import { describeBytes, makeUnderstand, mediaRef } from '../src/media.ts';
import type { MediaRef, UnderstandOptions } from '../src/media.ts';
import { GUEST, OWNER, decision, setup } from './helpers.ts';

const TOKEN = '123:SECRET';
const voice: MediaRef = { kind: 'voice', fileId: 'v1', mime: 'audio/ogg', duration: 5, size: 1000 };
const photo: MediaRef = { kind: 'photo', fileId: 'p1', mime: 'image/jpeg', size: 1000 };

interface Seen {
  url: string;
  init?: RequestInit;
}

/** Telegram отдаёт три байта файла, любой другой адрес — ответ провайдера. */
function fakeFetch(providerReply: unknown, status = 200) {
  const seen: Seen[] = [];
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), init });
    if (String(url).startsWith('https://api.telegram.org/file/')) return new Response(new Uint8Array([1, 2, 3]));
    return new Response(typeof providerReply === 'string' ? providerReply : JSON.stringify(providerReply), { status });
  }) as typeof fetch;
  return { seen, fetchFn };
}

const api = (filePath: string | undefined = 'voice/1.oga') => ({ getFile: async () => ({ file_id: 'x', file_unique_id: 'y', file_path: filePath }) }) as unknown as Api;

const opts = (model: string, fetchFn: typeof fetch, keys: Record<string, string>): UnderstandOptions => ({ model, token: TOKEN, fetchFn, keys });

test('mediaRef: голосовое и самое крупное из разумных фото, текст и прочее не трогает', () => {
  assert.deepEqual(mediaRef({ voice: { file_id: 'v', duration: 4, file_size: 10 } }), { kind: 'voice', fileId: 'v', mime: 'audio/ogg', duration: 4, size: 10 });
  const sizes = [
    { file_id: 's', width: 90, height: 60 },
    { file_id: 'm', width: 800, height: 600 },
    { file_id: 'xl', width: 2560, height: 1920 },
  ];
  assert.equal(mediaRef({ photo: sizes })?.fileId, 'm');
  assert.equal(mediaRef({ photo: [sizes[2]!] })?.fileId, 'xl', 'если все огромные, берём что есть');
  assert.equal(mediaRef({ text: 'привет', voice: { file_id: 'v' } }), undefined);
  assert.equal(mediaRef({}), undefined);
});

test('gemini: родной метод, звук идёт inline_data, ключ в заголовке', async () => {
  const f = fakeFetch({ candidates: [{ content: { parts: [{ text: 'позвони ' }, { text: 'завтра' }] } }] });
  const text = await describeBytes(voice, Buffer.from([1, 2, 3]), opts('gemini:flash-test', f.fetchFn, { gemini: 'gk' }));
  assert.equal(text, 'позвони завтра');
  const call = f.seen[0]!;
  assert.equal(call.url, 'https://generativelanguage.googleapis.com/v1beta/models/flash-test:generateContent');
  assert.equal((call.init?.headers as Record<string, string>)['x-goog-api-key'], 'gk');
  const body = JSON.parse(String(call.init?.body)) as { contents: { parts: { inline_data?: { mime_type: string; data: string } }[] }[] };
  assert.deepEqual(body.contents[0]!.parts[1]!.inline_data, { mime_type: 'audio/ogg', data: Buffer.from([1, 2, 3]).toString('base64') });
});

test('openai: голосовое уходит на transcriptions файлом, ключ в Authorization', async () => {
  const f = fakeFetch({ text: ' привет, как дела ' });
  const text = await describeBytes(voice, Buffer.from([1, 2, 3]), opts('openai:whisper-test', f.fetchFn, { openai: 'ok' }));
  assert.equal(text, 'привет, как дела');
  assert.equal(f.seen[0]!.url, 'https://api.openai.com/v1/audio/transcriptions');
  assert.equal((f.seen[0]!.init?.headers as Record<string, string>).Authorization, 'Bearer ok');
  assert.ok(f.seen[0]!.init?.body instanceof FormData);
  assert.equal((f.seen[0]!.init?.body as FormData).get('model'), 'whisper-test');
});

test('openrouter: фото уходит картинкой в data-ссылке, звук не поддерживается', async () => {
  const f = fakeFetch({ choices: [{ message: { content: 'На фото чек на 500 рублей' } }] });
  const o = opts('openrouter:vision-test', f.fetchFn, { openrouter: 'rk' });
  assert.equal(await describeBytes(photo, Buffer.from([1, 2, 3]), o), 'На фото чек на 500 рублей');
  const body = JSON.parse(String(f.seen[0]!.init?.body)) as { messages: { content: { type: string; image_url?: { url: string } }[] }[] };
  assert.match(body.messages[0]!.content[1]!.image_url!.url, /^data:image\/jpeg;base64,/);
  await assert.rejects(describeBytes(voice, Buffer.from([1]), o), /gemini или openai/);
});

test('anthropic: фото блоком image, голосовые отклоняются, без ключа понятная ошибка', async () => {
  const f = fakeFetch({ content: [{ type: 'text', text: 'Скриншот переписки' }] });
  assert.equal(await describeBytes(photo, Buffer.from([1]), opts('anthropic:m', f.fetchFn, { anthropic: 'ak' })), 'Скриншот переписки');
  const body = JSON.parse(String(f.seen[0]!.init?.body)) as { messages: { content: { type: string }[] }[] };
  assert.equal(body.messages[0]!.content[0]!.type, 'image');
  await assert.rejects(describeBytes(voice, Buffer.from([1]), opts('anthropic:m', f.fetchFn, { anthropic: 'ak' })), /не расшифровывает голосовые/);
  await assert.rejects(describeBytes(photo, Buffer.from([1]), opts('gemini:m', f.fetchFn, {})), /нет ключа/);
});

test('makeUnderstand: скачивает файл у Telegram и отдаёт на разбор', async () => {
  const f = fakeFetch({ candidates: [{ content: { parts: [{ text: 'расшифровка' }] } }] });
  const understand = makeUnderstand(opts('gemini:m', f.fetchFn, { gemini: 'gk' }));
  assert.equal(await understand(api(), voice), 'расшифровка');
  assert.equal(f.seen[0]!.url, `https://api.telegram.org/file/bot${TOKEN}/voice/1.oga`);
});

test('makeUnderstand: длинное, тяжёлое и пустое провайдеру не отправляется, причина названа словами', async () => {
  const f = fakeFetch({ candidates: [{ content: { parts: [{ text: 'x' }] } }] });
  const understand = makeUnderstand(opts('gemini:m', f.fetchFn, { gemini: 'gk' }));
  await assert.rejects(understand(api(), { ...voice, duration: 600 }), /голосовое длиннее 120 секунд/);
  await assert.rejects(understand(api(), { ...photo, size: 50 * 1024 * 1024 }), /файл больше 5 МБ/);
  await assert.rejects(understand(api(''), voice), /Telegram не дал путь к файлу/);
  assert.equal(f.seen.length, 0, 'ни одного обращения по сети');
  const empty = makeUnderstand(opts('gemini:m', fakeFetch({ candidates: [{ content: { parts: [{ text: '  ' }] } }] }).fetchFn, { gemini: 'gk' }));
  await assert.rejects(empty(api(), voice), /не нашлось речи/);
  const blank = makeUnderstand(opts('gemini:m', fakeFetch({ candidates: [{ content: { parts: [{ text: '' }] } }] }).fetchFn, { gemini: 'gk' }));
  await assert.rejects(blank(api(), photo), /не описала изображение/);
});

test('makeUnderstand: ошибка Telegram не выдаёт токен бота', async () => {
  const fetchFn = (async () => new Response('нет', { status: 404 })) as typeof fetch;
  const understand = makeUnderstand(opts('gemini:m', fetchFn, { gemini: 'gk' }));
  await assert.rejects(understand(api(), voice), (e: Error) => /404/.test(e.message) && !e.message.includes('SECRET'));
});

// ——— Конвейер ———

const voiceMsg = { text: undefined, voice: { file_id: 'v', duration: 3 } };

test('голосовое: модель получает расшифровку, но ответ идёт только черновиком', async () => {
  const seen: MediaRef[] = [];
  const t = setup({ understand: async (_api, ref) => (seen.push(ref), 'перезвони мне завтра'), answers: [decision({ action: 'reply', reply: 'Передам' })] });
  await t.guestSays('', voiceMsg);
  await t.business.flush();
  assert.match(t.asked[0]!.user, /\[голосовое сообщение, расшифровка: «перезвони мне завтра»\]/);
  assert.equal(seen[0]?.fileId, 'v');
  assert.equal(t.sentTo(GUEST).length, 0, 'по расшифровке автоответ не уходит');
  assert.match(String(t.sentTo(OWNER)[0]?.payload.text), /расшифровк/);
  // В истории лежит расшифровка, а не пометка.
  assert.match(t.store.history(String(GUEST))[0]!.text, /перезвони мне завтра/);
});

test('фото с подписью: описание встаёт на место пометки, подпись остаётся', async () => {
  const t = setup({ understand: async () => 'чек на 500 рублей', answers: [decision({ action: 'hold', reply: 'Посмотрю', reason: 'фото' })] });
  await t.guestSays('', { text: undefined, caption: 'вот оплата', photo: [{ file_id: 'a', width: 90, height: 90 }, { file_id: 'b', width: 800, height: 600 }] });
  await t.business.flush();
  assert.match(t.asked[0]!.user, /\[фото: чек на 500 рублей\] вот оплата/);
});

test('сбой разбора: остаётся пометка, как раньше, и бот не падает', async () => {
  const t = setup({
    understand: async () => {
      throw new Error('HTTP 503');
    },
    answers: [decision({ action: 'hold', reply: 'Посмотрю', reason: 'голосовое' })],
  });
  await t.guestSays('', voiceMsg);
  await t.business.flush();
  assert.match(t.asked[0]!.user, /\[голосовое сообщение\]/);
  assert.doesNotMatch(t.asked[0]!.user, /расшифровка/);
  assert.equal(t.sentTo(OWNER).length, 1);
});

test('без MEDIA_MODEL вложение разбирать нечем: пометка, файл никуда не уходит', async () => {
  const t = setup({ answers: [decision({ action: 'hold', reply: 'Посмотрю', reason: 'голосовое' })] });
  await t.guestSays('', voiceMsg);
  await t.business.flush();
  assert.match(t.asked[0]!.user, /\[голосовое сообщение\]/);
  assert.equal(t.calls.filter((c) => c.method === 'getFile').length, 0);
});

test('когда бот в этом чате молчит, файл провайдеру не отдаётся', async () => {
  let called = 0;
  const t = setup({ understand: async () => (called++, 'текст'), answers: [decision({ action: 'silence' })] });
  await t.ownerPresses(`c:off:${GUEST}`);
  await t.guestSays('', voiceMsg);
  await t.business.flush();
  assert.equal(called, 0);
  // И когда владелец только что написал сам.
  const t2 = setup({ understand: async () => (called++, 'текст'), answers: [decision({ action: 'silence' })] });
  await t2.ownerWritesInGuestChat('сейчас отвечу');
  await t2.guestSays('', voiceMsg);
  await t2.business.flush();
  assert.equal(called, 0);
});

test('сбой разбора: причина видна владельцу прямо в черновике, а не только в логе', async () => {
  const t = setup({
    understand: async () => {
      throw new Error('HTTP 400: API key not valid');
    },
    answers: [decision({ action: 'reply', reply: 'Хорошо, передам' })],
  });
  await t.guestSays('', voiceMsg);
  await t.business.flush();
  assert.equal(t.sentTo(GUEST).length, 0);
  assert.match(String(t.sentTo(OWNER)[0]?.payload.text), /не удалось разобрать: HTTP 400: API key not valid/);
});

test('разбор выключен, а голосовое пришло: в черновике сказано, где его включить, даже если модель хотела ответить сама', async () => {
  const t = setup({ answers: [decision({ action: 'reply', reply: 'Хорошо, передам' })] });
  await t.guestSays('', voiceMsg);
  await t.business.flush();
  assert.equal(t.sentTo(GUEST).length, 0, 'ничего не ушло без одобрения');
  assert.match(String(t.sentTo(OWNER)[0]?.payload.text), /разбор выключен.*Голосовые и фото/);
});

test('разбор выключен, но пришёл обычный текст: подсказки про MEDIA_MODEL нет', async () => {
  const t = setup({ answers: [decision({ action: 'reply', reply: 'Здравствуйте' })] });
  await t.guestSays('привет');
  await t.business.flush();
  assert.equal(t.sentTo(GUEST).length, 1);
  assert.equal(t.sentTo(OWNER).length, 0);
});
