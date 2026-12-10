// Пробный прогон без Telegram: что бы секретарь решил про это сообщение.
//   npm run dry-run -- "сколько стоит консультация?" -n 3
// Нужен ключ модели в .env. Каждый образец — отдельный запрос к модели, поэтому по умолчанию он один.
import { config } from '../src/config.ts';
import { describeNow } from '../src/checks.ts';
import { decide } from '../src/decide.ts';
import { makeFacts } from '../src/facts.ts';
import { makeAsk } from '../src/llm.ts';

const args = process.argv.slice(2);
const nIndex = args.indexOf('-n');
const samples = nIndex >= 0 ? Math.max(1, Number(args.splice(nIndex, 2)[1]) || 1) : 1;
const message = args.join(' ').trim();
if (!message) {
  console.error('Использование: npm run dry-run -- "текст сообщения" [-n 3]');
  process.exit(1);
}

const ask = makeAsk({ models: config.models, customBaseUrl: config.customBaseUrl, log: (m) => console.error(m), laps: 1 });
const facts = makeFacts(config.factsPath)();
if (!facts.trim()) console.error('(заметок нет: data/facts.md пуст или не создан, секретарь не знает о тебе ничего)');

for (let i = 1; i <= samples; i++) {
  const outcome = await decide({
    ask,
    prompt: { speakAs: config.speakAs, ownerName: config.ownerName, now: describeNow(new Date(), config.timezone), quiet: false, facts },
    history: [],
    incoming: message,
    mode: 'auto',
    capReached: false,
  });
  console.log(`\n— образец ${i} —`);
  switch (outcome.kind) {
    case 'send':
      console.log(`ОТВЕТИЛ БЫ САМ (${outcome.model}):\n${outcome.parts.join('\n---\n')}`);
      break;
    case 'draft':
      console.log(`ПРИНЁС БЫ ЧЕРНОВИК (${outcome.model}):\n${outcome.reply}\nпричина: ${outcome.why}`);
      break;
    case 'urgent':
      console.log(`ПОДНЯЛ БЫ ТРЕВОГУ (${outcome.model}): ${outcome.why}`);
      break;
    case 'silence':
      console.log(`ПРОМОЛЧАЛ БЫ (${outcome.model})`);
      break;
    case 'fail':
      console.log('ни одна модель не ответила (см. строки выше)');
  }
  if ('relay' in outcome && outcome.relay) console.log(`передать владельцу: ${outcome.relay}`);
}
