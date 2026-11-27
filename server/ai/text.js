// Лёгкий NLP для русского и английского: токенизация, стоп-слова, стемминг,
// синонимы предметной области и символьные триграммы. Работает без внешних моделей —
// это «офлайн-мозг» EventMind и основа для поиска/дедупликации даже при подключённом Claude.

const STOP_RU = `а без более бы был была были было быть в вам вас ведь весь во вот все всего всех вы где да даже для до его ее ей ему если есть еще же за здесь и из или им их к как ко когда кто ли либо мне может мы на надо наш не него нее нет ни них но ну о об однако он она они оно от очень по под при с со так также такой там те тем то того тоже той только том ты у уже хотя чего чей чем что чтобы чье чья эта эти это я как-то какой какая какие который которая которые можно нужно будет будут свой своя свои этот этой этом этого тот тут про через после перед между раз ещё вообще просто сейчас где-то куда откуда почему зачем сколько хочу хотел хотела хотим расскажите скажите подскажите пожалуйста вопрос спасибо меня мой моя мои нам наши нас вами ваш ваша ваши себя себе сам сама сами`.split(/\s+/);

const STOP_EN = `a about above after again all am an and any are as at be because been before being below between both but by can could did do does doing down during each few for from further had has have having he her here hers him his how i if in into is it its just me more most my no nor not now of off on once only or other our out over own same she should so some such than that the their them then there these they this those through to too under until up very was we were what when where which while who whom why will with you your yours please thanks`.split(/\s+/);

export const STOPWORDS = new Set([...STOP_RU, ...STOP_EN]);

// Общие слова без темы: фильтруются по основе, чтобы отсечь все словоформы
const GENERIC = `должен должна должны нужен нужна нужны используете использовать использовать понять понимать считаете думаете можете
делаете делать сделать работает работают получается получить лучше хуже несет несёт есть вообще именно реально например стоит
будет бывает какой каких каком кто проблема вопрос вопросы практике практика сильный сильных хороший хорошие первый первыми новый
новые большой большие разный разные часто много мало оставаться уходил уходить идет идёт проходит рассказать расскажите знать
случае случай способ способы вариант варианты пример примеры почему зачем вашем вашей вашего ваших команде команда сторона
важно главное нужно надо лучший лучшие свой опыт ли все-таки нашего нашей нашем нашим наших вашим доклад доклады посоветуй посоветуйте найти ищу искать ищем хочется такое такие таких такую что-то кто-то взять`.split(/\s+/);
const GENERIC_STEMS = new Set();

// ---------- Стеммер для русского (упрощённый Snowball/Porter) ----------
const VOWELS = /[аеиоуыэюя]/;
const PERFECTIVE_GERUND_1 = /(?<=[ая])(в|вши|вшись)$/;
const PERFECTIVE_GERUND_2 = /(ив|ивши|ившись|ыв|ывши|ывшись)$/;
const REFLEXIVE = /(ся|сь)$/;
const ADJECTIVE = /(ее|ие|ые|ое|ими|ыми|ей|ий|ый|ой|ем|им|ым|ом|его|ого|ему|ому|их|ых|ую|юю|ая|яя|ою|ею)$/;
const PARTICIPLE_1 = /(?<=[ая])(ем|нн|вш|ющ|щ)$/;
const PARTICIPLE_2 = /(ивш|ывш|ующ)$/;
const VERB_1 = /(?<=[ая])(ла|на|ете|йте|ли|й|л|ем|н|ло|но|ет|ют|ны|ть|ешь|нно)$/;
const VERB_2 = /(ила|ыла|ена|ейте|уйте|ите|или|ыли|ей|уй|ил|ыл|им|ым|ен|ило|ыло|ено|ят|ует|уют|ит|ыт|ены|ить|ыть|ишь|ую|ю)$/;
const NOUN = /(а|ев|ов|ие|ье|е|иями|ями|ами|еи|ии|и|ией|ей|ой|ий|й|иям|ям|ием|ем|ам|ом|о|у|ах|иях|ях|ы|ь|ию|ью|ю|ия|ья|я)$/;
const DERIVATIONAL = /(ост|ость)$/;
const SUPERLATIVE = /(ейш|ейше)$/;

function stemRu(word) {
  const m = word.match(VOWELS);
  if (!m) return word;
  const prefix = word.slice(0, m.index + 1);
  let rv = word.slice(m.index + 1);

  // Шаг 1
  let replaced = rv.replace(PERFECTIVE_GERUND_2, '');
  if (replaced === rv) replaced = rv.replace(PERFECTIVE_GERUND_1, '');
  if (replaced !== rv) {
    rv = replaced;
  } else {
    rv = rv.replace(REFLEXIVE, '');
    const adj = rv.replace(ADJECTIVE, '');
    if (adj !== rv) {
      rv = adj;
      const p = rv.replace(PARTICIPLE_2, '');
      rv = p !== rv ? p : rv.replace(PARTICIPLE_1, '');
    } else {
      const v = rv.replace(VERB_2, '');
      if (v !== rv) rv = v;
      else {
        const v1 = rv.replace(VERB_1, '');
        rv = v1 !== rv ? v1 : rv.replace(NOUN, '');
      }
    }
  }
  // Шаг 2
  rv = rv.replace(/и$/, '');
  // Шаг 3 (упрощённо: вместо R2 — минимальная длина основы)
  if (rv.length > 4) rv = rv.replace(DERIVATIONAL, '');
  // Шаг 4
  if (/нн$/.test(rv)) rv = rv.slice(0, -1);
  else {
    const s = rv.replace(SUPERLATIVE, '');
    if (s !== rv) rv = s.replace(/нн$/, 'н');
    else rv = rv.replace(/ь$/, '');
  }
  return prefix + rv;
}

function stemEn(word) {
  if (word.length <= 3) return word;
  return word
    .replace(/(ies)$/, 'y')
    .replace(/(sses)$/, 'ss')
    .replace(/([^s])s$/, '$1')
    .replace(/(ing|edly|ed|ly)$/, '')
    .replace(/(ation|ational)$/, 'at');
}

export function stem(word) {
  if (/[а-я]/.test(word)) return word.length <= 3 ? word : stemRu(word);
  return stemEn(word);
}

// ---------- Синонимы предметной области → канонический термин ----------
const SYNONYMS = {
  ai: ['ии', 'ai', 'ai-', 'искин'],
  genai: ['genai', 'gen-ai'],
  llm: ['llm', 'ллм', 'llms', 'gpt', 'chatgpt', 'gpt-5', 'claude', 'gemini', 'llama', 'лм'],
  rag: ['rag', 'раг', 'ретривал', 'retrieval'],
  agent: ['агент', 'агенты', 'агентов', 'агентный', 'агентные', 'agent', 'agents', 'agentic', 'мультиагентный', 'мультиагентные'],
  ml: ['ml', 'мл'],
  mlops: ['mlops', 'млопс', 'llmops'],
  cv: ['cv', 'зрение', 'vision'],
  neural: ['нейросеть', 'нейросети', 'нейросетей', 'нейронный', 'нейронные', 'нейронка', 'нейронки', 'neural'],
  prompt: ['промпт', 'промпты', 'промптинг', 'prompt', 'prompting', 'промптов'],
  startup: ['стартап', 'стартапы', 'стартапов', 'startup', 'startups'],
  invest: ['инвестиции', 'инвестор', 'инвесторы', 'инвесторов', 'инвестиций', 'венчур', 'венчурный', 'investor', 'investment', 'vc', 'фандрайзинг', 'fundraising'],
  hiring: ['найм', 'нанимаю', 'нанять', 'вакансия', 'вакансии', 'hiring', 'hr', 'рекрутинг', 'рекрутер'],
  job: ['работа', 'работу', 'трудоустройство', 'job', 'стажировка', 'стажировку', 'internship'],
  python: ['python', 'питон', 'пайтон'],
  security: ['безопасность', 'безопасности', 'security', 'кибербезопасность', 'джейлбрейк', 'jailbreak'],
  ethics: ['этика', 'этики', 'ethics', 'регулирование', 'регуляторика', 'закон'],
  data: ['данные', 'данных', 'датасет', 'датасеты', 'dataset', 'data', 'датасетов'],
  product: ['продукт', 'продукты', 'продуктовый', 'product', 'pm', 'продакт'],
  design: ['дизайн', 'дизайнер', 'design', 'ux', 'ui'],
  voice: ['голос', 'голосовой', 'голосовые', 'speech', 'речь', 'voice', 'asr', 'tts'],
  medicine: ['медицина', 'медицине', 'медицинский', 'здравоохранение', 'health', 'healthcare', 'врач', 'врачей'],
  education: ['образование', 'обучение', 'edtech', 'education', 'студент', 'студенты', 'школа'],
  finance: ['финансы', 'финтех', 'fintech', 'банк', 'банки', 'банков', 'finance'],
  food: ['еда', 'обед', 'обеда', 'кофе', 'кофе-брейк', 'перекус', 'ланч', 'lunch', 'coffee', 'покушать', 'поесть', 'буфет', 'кейтеринг'],
  wifi: ['wifi', 'wi-fi', 'вайфай', 'интернет', 'пароль'],
  location: ['где', 'находится', 'пройти', 'карта', 'зал', 'этаж', 'навигация', 'гардероб', 'туалет', 'парковка'],
  finetune: ['файнтюнинг', 'fine-tuning', 'finetuning', 'дообучение', 'дообучить', 'lora'],
  eval: ['eval', 'evals', 'оценка', 'оценки', 'метрики', 'метрика', 'бенчмарк', 'бенчмарки', 'benchmark', 'измерять', 'измеряете', 'измерить', 'оценивать', 'оцениваете', 'оценить', 'измерение'],
  opensource: ['опенсорс', 'open-source', 'opensource', 'открытые', 'oss'],
  robot: ['робот', 'роботы', 'робототехника', 'robotics', 'дрон', 'дроны'],
  code: ['код', 'кода', 'кодинг', 'программирование', 'разработка', 'разработчик', 'разработчиков', 'coding', 'developer', 'dev', 'copilot', 'кодогенерация'],
};

const MULTIWORD = [
  [/искусственн\S*\s+интеллект\S*/g, ' ai '],
  [/машинн\S*\s+обучени\S*/g, ' ml '],
  [/язык\S*\s+модел\S*/g, ' llm '],
  [/компьютерн\S*\s+зрени\S*/g, ' cv '],
  [/генеративн\S*/g, ' genai '],
  [/fine\s+tun\S*/g, ' finetune '],
  [/open\s+source/g, ' opensource '],
];

const CANON = new Map();
for (const [canon, words] of Object.entries(SYNONYMS)) {
  for (const w of words) CANON.set(stem(w.toLowerCase()), canon);
  CANON.set(canon, canon);
}
for (const w of GENERIC) GENERIC_STEMS.add(stem(w));

/** Является ли термин доменным (каноническим синонимом). */
export const isDomainTerm = (t) => CANON.get(t) === t;

export function normalize(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[«»"“”„]/g, ' ');
}

const CANON_LABEL = {
  ai: 'ИИ', llm: 'LLM', rag: 'RAG', agent: 'AI-агенты', ml: 'ML', mlops: 'MLOps', cv: 'компьютерное зрение',
  neural: 'нейросети', prompt: 'промпты', startup: 'стартапы', invest: 'инвестиции', hiring: 'найм',
  job: 'работа', python: 'Python', security: 'безопасность', ethics: 'этика и регулирование', data: 'данные',
  product: 'продукт', design: 'дизайн', voice: 'голосовые технологии', medicine: 'медицина',
  education: 'образование', finance: 'финтех', finetune: 'дообучение', eval: 'оценка моделей',
  opensource: 'open source', robot: 'робототехника', code: 'разработка', genai: 'генеративный ИИ',
};

/** Текст → [{term, word}]: термин (стем или канонический синоним) и исходное слово. */
export function termsWithSurface(text) {
  let t = normalize(text);
  for (const [re, rep] of MULTIWORD) t = t.replace(re, rep);
  const raw = t.match(/[a-zа-я0-9][a-zа-я0-9+#-]*/g) || [];
  // Составные слова («ИИ-агенты», «LLM-приложений») делим на части,
  // если целиком они не являются известным термином (wi-fi, open-source, gpt-5…)
  const tokens = [];
  for (let tok of raw) {
    tok = tok.replace(/-+$/, '');
    if (tok.includes('-') && !CANON.has(tok) && !CANON.has(stem(tok))) tokens.push(...tok.split('-').filter(Boolean));
    else tokens.push(tok);
  }
  const out = [];
  for (const tok of tokens) {
    if (tok.length < 2 && !/\d/.test(tok)) continue;
    if (STOPWORDS.has(tok)) continue;
    const s = stem(tok);
    const canon = CANON.get(s) || CANON.get(tok);
    if (!canon && GENERIC_STEMS.has(s)) continue;
    out.push({ term: canon || s, word: canon ? CANON_LABEL[canon] || tok : tok });
  }
  return out;
}

/** Текст → массив терминов (стеммы + канонические синонимы), без стоп-слов. */
export const terms = (text) => termsWithSurface(text).map((x) => x.term);

/** Карта термин → читаемая форма (для объяснений пользователю). */
export function surfaceMap(...texts) {
  const map = new Map();
  for (const text of texts) for (const { term, word } of termsWithSurface(text)) if (!map.has(term)) map.set(term, word);
  return map;
}

/** Символьные триграммы — устойчивы к опечаткам и словоформам. */
export function trigrams(text) {
  const t = ` ${normalize(text).replace(/[^a-zа-я0-9]+/g, ' ').trim()} `;
  const set = new Set();
  for (let i = 0; i < t.length - 2; i++) set.add(t.slice(i, i + 3));
  return set;
}

export function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

/** Разбивка на предложения (для экстрактивных конспектов). */
export function sentences(text) {
  return String(text || '')
    .replace(/\s+/g, ' ')
    .split(/(?<=[.!?…])\s+(?=[A-ZА-ЯЁ0-9«"])/)
    .map((s) => s.trim())
    .filter((s) => s.length > 20);
}

export function truncate(s, n) {
  s = String(s || '');
  return s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s;
}
