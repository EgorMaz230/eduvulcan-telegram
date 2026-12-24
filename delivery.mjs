import { createHmac } from 'node:crypto';

export class MonitorError extends Error {}

export function required(name) {
  const value = process.env[name];
  if (!value) throw new MonitorError(`Укажите ${name}.`);
  return value;
}

export async function publish(events, key, store, send) {
  const previous = await store.load();
  if (previous && (previous.version !== 1 || !Array.isArray(previous.seen) ||
      !previous.seen.every(id => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id)))) {
    throw new MonitorError('Файл состояния повреждён или имеет неизвестный формат.');
  }

  const seen = new Set(previous?.seen ?? []);
  const counts = new Map();
  let sent = 0;
  for (const { identity, message } of events) {
    const value = JSON.stringify(identity);
    const count = (counts.get(value) ?? 0) + 1;
    counts.set(value, count);
    const id = createHmac('sha256', key).update(JSON.stringify([value, count])).digest('hex');
    if (seen.has(id)) continue;
    if (previous) await send(message);
    seen.add(id);
    if (previous) {
      await store.save({ version: 1, seen: [...seen] });
      sent++;
    }
  }

  if (!previous) await store.save({ version: 1, seen: [...seen] });
  return { baseline: !previous, sent };
}

export function githubStore() {
  const repo = required('GITHUB_REPOSITORY');
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new MonitorError('Некорректный GITHUB_REPOSITORY.');
  const url = `https://api.github.com/repos/${repo}/contents/.monitor-state.json`;
  const branch = required('STATE_BRANCH');
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${required('STATE_TOKEN')}`,
    'X-GitHub-Api-Version': '2022-11-28',
  };
  let sha;

  return {
    async load() {
      const response = await fetch(`${url}?ref=${encodeURIComponent(branch)}`, {
        headers, signal: AbortSignal.timeout(20000),
      });
      if (response.status === 404) {
        const ref = await fetch(`https://api.github.com/repos/${repo}/branches/${encodeURIComponent(branch)}`, {
          headers, signal: AbortSignal.timeout(20000),
        });
        if (ref.ok) return null;
      }
      if (!response.ok) throw new MonitorError(`Чтение состояния GitHub не удалось (HTTP ${response.status}).`);
      const file = await response.json();
      sha = file.sha;
      if (!sha || file.encoding !== 'base64') throw new MonitorError('GitHub вернул неожиданный формат файла состояния.');
      try {
        return JSON.parse(Buffer.from(file.content, 'base64').toString('utf8'));
      } catch {
        throw new MonitorError('Не удалось прочитать файл состояния GitHub.');
      }
    },
    async save(state) {
      const response = await fetch(url, {
        method: 'PUT',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          branch, sha, message: 'Update monitor state',
          content: Buffer.from(JSON.stringify(state) + '\n').toString('base64'),
        }),
        signal: AbortSignal.timeout(20000),
      });
      if (!response.ok) throw new MonitorError(`Запись состояния GitHub не удалась (HTTP ${response.status}).`);
      sha = (await response.json()).content?.sha;
      if (!sha) throw new MonitorError('GitHub не подтвердил версию файла состояния.');
    },
  };
}

export async function telegramSender() {
  const token = required('TELEGRAM_BOT_TOKEN');
  const chatId = required('TELEGRAM_CHAT_ID');
  if (!/^\d+:[\w-]+$/.test(token) || !/^[1-9]\d*$/.test(chatId)) {
    throw new MonitorError('Проверьте токен Telegram и числовой ID личного чата.');
  }
  const check = await fetch(`https://api.telegram.org/bot${token}/getChat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId }),
    signal: AbortSignal.timeout(20000),
  });
  if (!check.ok) {
    throw new MonitorError(`Telegram не подтвердил доступ к чату (HTTP ${check.status}). Проверьте токен и ID, затем нажмите Start в чате с ботом.`);
  }
  const chat = await check.json();
  if (!chat.ok || chat.result?.type !== 'private' || String(chat.result.id) !== chatId) {
    throw new MonitorError('Telegram не подтвердил указанный личный чат.');
  }
  console.log('Доступ к личному чату Telegram подтверждён.');
  return async message => {
    const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text: message }),
      signal: AbortSignal.timeout(20000),
    });
    if (!response.ok || !(await response.json()).ok) {
      throw new MonitorError(`Telegram не подтвердил отправку (HTTP ${response.status}).`);
    }
  };
}
