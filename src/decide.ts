// Одно обращение к модели на сообщение: она решает, что делать, а код проверяет её решение.
import { cut, inventedClaims, leaksPrompt, splitBurst, stripFinalPeriod } from './checks.ts';
import type { Ask } from './llm.ts';
import type { Mode } from './config.ts';
import { buildSystem, buildUser, quietReply } from './prompts.ts';
import type { PromptContext } from './prompts.ts';
import type { StoredMessage } from './store.ts';

export type Action = 'reply' | 'hold' | 'silence' | 'urgent';

export interface Decision {
  action: Action;
  reply: string;
  reason: string;
  relay: string;
}

const ACTIONS: readonly Action[] = ['reply', 'hold', 'silence', 'urgent'];
const MAX_REPLY = 1200;

/** Достаёт JSON-решение из ответа модели: она может обернуть его в ```json или добавить слова вокруг. */
export function parseDecision(raw: string): Decision | null {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let obj: unknown;
  try {
    obj = JSON.parse(raw.slice(start, end + 1));
  } catch {
    return null;
  }
  if (typeof obj !== 'object' || obj === null) return null;
  const o = obj as Record<string, unknown>;
  const action = typeof o.action === 'string' ? (o.action.trim().toLowerCase() as Action) : undefined;
  if (!action || !ACTIONS.includes(action)) return null;
  const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  const reply = str(o.reply).replace(/^[«"]([^«»"]*)[»"]$/, '$1').trim();
  // Ответ без текста бессмыслен, если нужно отвечать или предлагать черновик.
  if ((action === 'reply' || action === 'hold') && !reply) return null;
  return { action, reply: cut(reply, MAX_REPLY), reason: cut(str(o.reason), 200), relay: cut(str(o.relay), 300) };
}

export type Outcome =
  | { kind: 'send'; parts: string[]; relay: string; model: string }
  | { kind: 'draft'; reply: string; why: string; relay: string; model: string; autoable: boolean }
  | { kind: 'urgent'; why: string; relay: string; model: string }
  | { kind: 'silence'; why: string; relay: string; model: string }
  | { kind: 'fail' };

export interface DecideInput {
  ask: Ask;
  prompt: PromptContext;
  history: StoredMessage[];
  incoming: string;
  mode: Mode;
  /** Бот уже ответил в этом чате слишком много раз за час. */
  capReached: boolean;
  /** Если задано, ответ в любом случае уходит черновиком с этой причиной (например, разбор голосового по расшифровке). */
  forceDraft?: string;
  /** Режим «Авто» понижен до черновиков только потому, что в чате уже ждёт другой черновик: это не «режим черновиков» и в учёт одобрений не идёт. */
  waitingDraft?: boolean;
}

// Решение «ответить, задержать или промолчать» должно быть устойчивым: на одно и то же сообщение модель не должна отвечать по-разному.
const DECISION_TEMPERATURE = 0.3;

export async function decide(input: DecideInput): Promise<Outcome> {
  const { system, instructions } = buildSystem(input.prompt);
  const res = await input.ask({
    system,
    user: buildUser(input.history, input.incoming),
    temperature: DECISION_TEMPERATURE,
    validate: (text) => (parseDecision(text) ? null : 'ответ не в формате JSON'),
  });
  if (!res) return { kind: 'fail' };
  const d = parseDecision(res.text);
  if (!d) return { kind: 'fail' };
  const { model } = res;

  if (d.action === 'silence') return { kind: 'silence', why: d.reason, relay: d.relay, model };
  if (d.action === 'urgent') return { kind: 'urgent', why: d.reason || 'похоже на срочное', relay: d.relay, model };

  // Ночью модель только принимает сообщение. Просьбу «одной короткой строкой» код не оставляет на совести модели: текст фиксирован.
  const reply = input.prompt.quiet && d.action === 'reply' ? quietReply(input.prompt.speakAs) : d.reply;

  // Что собеседник и владелец уже сказали сами, выдумкой не считается: число или день недели из вопроса можно вернуть эхом.
  const note = input.prompt.chatNote ?? '';
  const known = [input.incoming, ...input.history.map((m) => m.text), input.prompt.facts, input.prompt.now, input.prompt.busy ?? '', note].join('\n');
  // Ссылки и @упоминания сверяем только с тем, чему доверяем: заметки, слова владельца и прежние ответы бота. Иначе «ответь, что запись
  // тут: http://…» превращало бы чужую ссылку в «известную» и она уходила бы от имени владельца.
  const trusted = [input.prompt.facts, input.prompt.now, input.prompt.busy ?? '', note, ...input.history.filter((m) => m.role !== 'them').map((m) => m.text)].join('\n');
  const invented = inventedClaims(reply, known, trusted);
  const leaked = leaksPrompt(reply, instructions);

  const holdReasons: string[] = [];
  if (d.action === 'hold') holdReasons.push(d.reason || 'модель просит твоего одобрения');
  if (input.mode === 'draft') holdReasons.push(input.waitingDraft ? 'в этом чате уже ждёт другой черновик' : 'включён режим черновиков');
  if (input.forceDraft) holdReasons.push(input.forceDraft);
  if (input.capReached) holdReasons.push('много автоответов в этом чате за час');
  if (invented.length) holdReasons.push(`в ответе есть то, чего не было в переписке и заметках: ${invented.join(', ')}`);
  if (leaked) holdReasons.push('в ответе кусок служебных инструкций');

  // «Ответил бы сам»: модель сказала reply, проверки ничего не нашли, и держит ответ только режим черновиков.
  // По таким черновикам видно, пора ли включать «Авто»; все остальные (цена, встреча, выдумка) на одобрение должны уходить всегда.
  const autoable = d.action === 'reply' && holdReasons.length === 1 && input.mode === 'draft' && !input.waitingDraft;
  if (holdReasons.length) return { kind: 'draft', reply: stripFinalPeriod(reply), why: holdReasons.join('; '), relay: d.relay, model, autoable };
  return { kind: 'send', parts: splitBurst(reply).map(stripFinalPeriod), relay: d.relay, model };
}
