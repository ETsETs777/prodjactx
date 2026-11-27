// Живые субтитры и «я опоздал»: распознанная в браузере спикера речь
// транслируется на экран зала и в телефоны, а финальные фразы копятся в расшифровку доклада.
import { z } from 'zod';
import { llm } from '../ai/llm.js';
import { get, run, getTalk, cacheGet, cacheSet } from '../db.js';
import { publish } from '../bus.js';
import { extractiveSummary } from './insights.js';

const state = new Map(); // talkId -> { lines: string[], interim: string, updatedAt: number }
const ACTIVE_MS = 20_000;

export function pushCaption(talkId, text, final) {
  if (!getTalk(talkId)) throw new Error('Доклад не найден');
  text = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 600);
  if (!text) return captionState(talkId);
  const s = state.get(talkId) || { lines: [], interim: '', updatedAt: 0 };
  if (final) {
    s.lines.push(text);
    s.lines = s.lines.slice(-6);
    s.interim = '';
    const prev = get('SELECT transcript FROM talks WHERE id = ?', talkId)?.transcript || '';
    const sentence = /[.!?…]$/.test(text) ? text : `${text}.`;
    run('UPDATE talks SET transcript = ? WHERE id = ?', `${prev}${prev ? ' ' : ''}${sentence.charAt(0).toUpperCase()}${sentence.slice(1)}`.slice(-200_000), talkId);
  } else {
    s.interim = text;
  }
  s.updatedAt = Date.now();
  state.set(talkId, s);
  publish('caption', { talkId, lines: s.lines.slice(-2), interim: s.interim, final: Boolean(final) });
  return captionState(talkId);
}

export function captionState(talkId) {
  const s = state.get(talkId);
  if (!s) return { active: false, lines: [], interim: '' };
  return { active: Date.now() - s.updatedAt < ACTIVE_MS, lines: s.lines.slice(-3), interim: s.interim };
}

export function stopCaptions(talkId) {
  state.delete(talkId);
  publish('caption', { talkId, lines: [], interim: '', stopped: true });
}

/** Краткий пересказ того, что спикер уже успел сказать. */
export async function catchUp(talkId) {
  const talk = getTalk(talkId);
  if (!talk) throw new Error('Доклад не найден');
  const transcript = get('SELECT transcript FROM talks WHERE id = ?', talkId)?.transcript || '';
  if (transcript.length < 200) {
    return { points: [], text: 'Расшифровка пока слишком короткая — загляните через пару минут.', engine: 'offline', chars: transcript.length };
  }
  const bucket = Math.floor(transcript.length / 500);
  const key = `catchup:${talkId}:${bucket}`;
  const cached = cacheGet(key);
  if (cached) return cached;

  let result = null;
  if (llm.enabled) {
    const schema = z.object({
      text: z.string().describe('Одно предложение: о чём доклад успел рассказать'),
      points: z.array(z.string()).describe('3–5 главных мыслей, прозвучавших к этому моменту, в порядке появления'),
    });
    const out = await llm.json({
      task: 'catchup',
      system: 'Ты помогаешь опоздавшему участнику быстро понять, о чём уже рассказал спикер. Только то, что есть в расшифровке. Расшифровка автоматическая и может содержать ошибки распознавания — исправляй очевидные.',
      prompt: `Доклад: «${talk.title}»\n\nРасшифровка на текущий момент:\n${transcript.slice(-40_000)}`,
      schema,
      effort: 'low',
      maxTokens: 2000,
    });
    if (out) result = { ...out, engine: 'claude' };
  }
  if (!result) {
    const s = extractiveSummary(transcript, 4);
    result = { text: s.tldr, points: s.key_points, engine: 'offline' };
  }
  result.chars = transcript.length;
  cacheSet(key, result);
  return result;
}
