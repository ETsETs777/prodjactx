// Загрузка демо-данных. Запуск: npm run seed  (флаг --reset очищает базу)
import { pathToFileURL } from 'node:url';
import { db, tx, run, setMeta } from '../db.js';
import { toLocalString, setDemoTime } from '../clock.js';
import * as demo from './demo-data.js';
import { importProgram } from '../modules/importer.js';
import { knowledge, invalidateKnowledge } from '../modules/knowledge.js';
import { quickModerate, findSimilar, topicFor, DUPLICATE_THRESHOLD } from '../modules/qa.js';
import { sentiment, extractiveSummary } from '../modules/insights.js';
import { invalidateMatching } from '../modules/matching.js';

const TRANSCRIPT_T02 = `Сегодня я расскажу, как мы построили RAG-систему для поиска по двум миллионам корпоративных документов. Главный вывод нашего проекта: качество RAG определяется не векторной базой, а подготовкой данных и оценкой. Первое, что мы сделали, — собрали eval-набор из трёхсот реальных вопросов сотрудников с эталонными ответами и ссылками на документы. Без такого набора любые улучшения превращаются в гадание. Второй важный шаг — чанкинг по структуре документа: мы режем по заголовкам и абзацам, а не по фиксированному числу токенов. Это дало плюс двенадцать процентов к полноте поиска на нашем eval-наборе. Третий шаг — гибридный поиск: BM25 находит точные термины, артикулы и номера договоров, а векторный поиск отвечает за смысл. После объединения результатов мы применяем реранкер, и именно реранкер дал самый большой прирост точности. Чтобы бороться с галлюцинациями, модель обязана цитировать источники, а ответ без цитаты мы считаем ошибкой. Мы автоматически проверяем, что каждое утверждение в ответе подтверждается найденным фрагментом. Доля ответов с галлюцинациями снизилась с восемнадцати до трёх процентов. Отдельная векторная база нам не понадобилась: на нашем объёме хватило Postgres с расширением для векторов. Мой совет командам: начните с eval-набора, затем улучшайте чанкинг и реранкинг, и только потом думайте о сложной инфраструктуре.`;

export function seedDemo({ reset = true } = {}) {
  const today = toLocalString(new Date()).slice(0, 10);
  if (reset) {
    db.exec(`DELETE FROM votes; DELETE FROM questions; DELETE FROM feedback; DELETE FROM favorites;
      DELETE FROM meetings; DELETE FROM announcements; DELETE FROM chat_log; DELETE FROM ai_cache;
      DELETE FROM poll_votes; DELETE FROM polls; DELETE FROM checkins;
      DELETE FROM attendees; DELETE FROM meta;`);
  }
  const startOf = (id) => demo.talks.find((t) => t[0] === id);
  const at = (hhmm, plusMin = 0) => {
    const [h, m] = hhmm.split(':').map(Number);
    const total = h * 60 + m + plusMin;
    return `${today}T${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
  };

  importProgram(
    {
      event: { ...demo.event, date: today },
      rooms: demo.rooms,
      talks: demo.talks.map(([id, start, end, room, kind, track, level, title, speakers, abstract, tags]) => ({
        id, title, abstract, track, level, kind, tags, speakers,
        room_id: room,
        start: `${today}T${start}`,
        end: `${today}T${end}`,
      })),
    },
    { keepEvent: false },
  );
  setMeta('event', { ...demo.event, date: today });
  setMeta('qa', { premoderation: false });
  invalidateKnowledge();

  tx(() => {
    for (const [id, name, role, company, about, looking, offering, interests] of demo.attendees) {
      run(
        'INSERT INTO attendees(id, name, role, company, about, looking_for, offering, interests, is_demo) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)',
        id, name, role, company, about, looking, offering, JSON.stringify(interests),
      );
    }
  });

  // Избранное демо-участников: 3 самых близких по интересам доклада
  const { talkIndex } = knowledge();
  tx(() => {
    for (const [id, , role, , about, , , interests] of demo.attendees) {
      const hits = talkIndex.search(`${interests.join(' ')} ${about} ${role}`, { k: 3, minScore: 0.03 });
      for (const h of hits) run('INSERT OR IGNORE INTO favorites(attendee_id, talk_id) VALUES (?, ?)', id, h.id);
    }
    for (const [talkId, ids] of Object.entries(demo.extraFavorites)) {
      for (const id of ids) run('INSERT OR IGNORE INTO favorites(attendee_id, talk_id) VALUES (?, ?)', id, talkId);
    }
  });

  // Вопросы из зала с офлайн-модерацией и голосами
  const voters = demo.attendees.map((a) => a[0]);
  let v = 0;
  let qn = 0;
  for (const [talkId, author, text, votes] of demo.questions) {
    const mod = quickModerate(text);
    const sim = findSimilar(talkId, text, { limit: 1 })[0];
    const dup = sim && sim.similarity >= DUPLICATE_THRESHOLD ? sim : null;
    const label = mod.label !== 'ok' ? mod.label : dup ? 'duplicate' : 'ok';
    const status = label === 'toxic' || label === 'spam' ? 'pending' : 'visible';
    const info = run(
      'INSERT INTO questions(talk_id, author, text, status, ai_label, ai_reason, duplicate_of, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      talkId, author, text, status, label,
      dup ? `Похож на вопрос #${dup.id} (${Math.round(dup.similarity * 100)}%)` : mod.reason,
      dup ? dup.id : null,
      at(startOf(talkId)[1], 3 + (qn++ % 4) * 2),
    );
    const qid = Number(info.lastInsertRowid);
    topicFor(qid);
    for (let i = 0; i < votes; i++) run('INSERT OR IGNORE INTO votes(question_id, attendee_id) VALUES (?, ?)', qid, voters[v++ % voters.length]);
    run('UPDATE questions SET votes = (SELECT COUNT(*) FROM votes WHERE question_id = ?) WHERE id = ?', qid, qid);
  }

  // Отзывы
  let f = 0;
  for (const [talkId, rating, comment] of demo.feedback) {
    run(
      'INSERT OR IGNORE INTO feedback(talk_id, attendee_id, rating, comment, sentiment, at) VALUES (?, ?, ?, ?, ?, ?)',
      talkId, voters[f % voters.length], rating, comment, sentiment(comment, rating), at(startOf(talkId)[2], 2 + (f++ % 4) * 5),
    );
  }

  demo.chatLog.forEach((q, i) => run("INSERT INTO chat_log(question, answer, engine, at) VALUES (?, '', 'offline', ?)", q, at('09:35', i * 13)));

  // Опросы с ответами демо-участников
  for (const [talkId, question, kind, options, status, answers] of demo.polls) {
    const info = run('INSERT INTO polls(talk_id, question, kind, options, status, ai_engine) VALUES (?, ?, ?, ?, ?, ?)', talkId, question, kind, JSON.stringify(options), status, 'offline');
    const pid = Number(info.lastInsertRowid);
    let p = 0;
    if (kind === 'choice') {
      answers.forEach((n, choice) => {
        for (let i = 0; i < n; i++) run('INSERT OR IGNORE INTO poll_votes(poll_id, attendee_id, choice, at) VALUES (?, ?, ?, ?)', pid, voters[p++ % voters.length], choice, at(startOf(talkId)[1], 3 + (p % 8)));
      });
    } else {
      for (const text of answers) run('INSERT OR IGNORE INTO poll_votes(poll_id, attendee_id, text, at) VALUES (?, ?, ?, ?)', pid, voters[p++ % voters.length], text, at(startOf(talkId)[1], 3 + (p % 7)));
    }
  }

  for (const [talkId, ids] of Object.entries(demo.checkins)) {
    for (const id of ids) run('INSERT OR REPLACE INTO checkins(attendee_id, talk_id, at) VALUES (?, ?, ?)', id, talkId, at(startOf(talkId)[1], 2));
  }
  run('UPDATE talks SET transcript = ? WHERE id = ?', demo.transcriptT08, 't08');

  // Конспект доклада по расшифровке (офлайн-экстрактивный)
  run('UPDATE talks SET transcript = ?, summary = ? WHERE id = ?', TRANSCRIPT_T02, JSON.stringify({ ...extractiveSummary(TRANSCRIPT_T02), takeaways: [], engine: 'offline', generated_at: new Date().toISOString() }), 't02');

  run("INSERT INTO announcements(text, level) VALUES ('Добро пожаловать на AI Frontier 2026! Задавайте вопросы спикерам прямо в приложении — AI объединит похожие.', 'info')");

  // Если сейчас вне часов конференции — включаем демо-время, чтобы «живые» функции были видны
  const hour = new Date().getHours();
  if (hour < 10 || hour >= 18) setDemoTime(`${today}T12:50`);
  else setDemoTime(null);

  invalidateKnowledge();
  invalidateMatching();
  return { talks: demo.talks.length, attendees: demo.attendees.length, questions: demo.questions.length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const res = seedDemo({ reset: true });
  console.log('Демо-данные загружены:', res);
}
