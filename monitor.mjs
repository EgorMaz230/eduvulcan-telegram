import { pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { MonitorError, githubStore, publish, required, telegramSender } from './delivery.mjs';

const loginUrl = 'https://eduvulcan.pl/logowanie';
const diagnostic = process.argv.includes('--diagnose');
const mode = process.env.MONITOR_MODE || 'preview';
const cancellation = /^ODWOŁANE$/i;
const settings = process.env;
const compact = value => value.replace(/\s+/gu, ' ').trim();

function action(page, name) {
  return page.getByRole('link', { name, exact: true })
    .or(page.getByRole('button', { name, exact: true }))
    .filter({ visible: true });
}

async function findPage(context, locate) {
  for (let attempt = 0; attempt < 30; attempt++) {
    for (const page of context.pages().reverse()) {
      if (await locate(page).count() === 1) return page;
    }
    await delay(500);
  }
  throw new MonitorError('Ожидаемый экран не открылся. Проверьте вход, профиль и наличие запроса подтверждения.');
}

async function login(context) {
  const page = await context.newPage();
  await page.goto(loginUrl, { waitUntil: 'domcontentloaded' });

  const privacyFrame = page.locator('#respect-privacy-frame');
  if (await privacyFrame.isVisible()) {
    await privacyFrame.contentFrame().getByRole('button', { name: 'Zgadzam się', exact: true })
      .click({ timeout: 10000 }).catch(() => {
        throw new MonitorError('Не удалось закрыть окно cookies на странице входа.');
      });
  }
  const loginInput = page.getByLabel(/^Login\s*:/i);
  await loginInput.waitFor({ timeout: 10000 }).catch(() => {
    throw new MonitorError('Не найдено поле логина на странице входа.');
  });
  await loginInput.fill(required('EDUVULCAN_EMAIL'), { timeout: 10000 });
  await action(page, 'Dalej').click({ timeout: 10000 }).catch(() => {
    throw new MonitorError('Кнопка Dalej на первом шаге входа недоступна.');
  });

  const password = page.locator('input[type=password]:visible');
  await password.waitFor({ timeout: 12000 }).catch(() => {
    throw new MonitorError('После ввода логина не появилась форма пароля.');
  });
  if (new URL(page.url()).origin !== new URL(loginUrl).origin) {
    throw new MonitorError('Форма пароля открылась на другом домене.');
  }
  const submit = action(page, 'Zaloguj');
  const robotCheck = page.getByText(/^Zabezpieczenie przed robotami - proszę czekać$/i);
  const challenge = page.locator([
    'iframe[title*="challenge" i]',
    'input[autocomplete="one-time-code"]',
    'input[name*="captcha" i]:not([type="hidden"])',
  ].join(',')).filter({ visible: true });
  if (await challenge.count()) throw new MonitorError('Вход остановлен на проверке eduVULCAN.');
  await password.fill(required('EDUVULCAN_PASSWORD'));
  let ready = false;
  for (let attempt = 0; attempt < 20; attempt++) {
    if (await challenge.count()) break;
    if (await submit.count() === 1 && await submit.isEnabled() && !await robotCheck.isVisible()) {
      ready = true;
      break;
    }
    await delay(500);
  }
  if (!ready) throw new MonitorError('Вход остановлен на проверке eduVULCAN.');
  await submit.click({ timeout: 10000 }).catch(() => {
    throw new MonitorError('Кнопка Zaloguj на втором шаге входа недоступна.');
  });

  const diary = await findPage(context, tab => action(tab, 'Dostęp do Dziennika'));
  const tutorial = action(diary, 'Zamknij samouczek');
  if (await tutorial.count() === 1) await tutorial.click();
  await action(diary, 'Dostęp do Dziennika').click();
  const profileName = settings.EDUVULCAN_PROFILE;
  const profile = tab => {
    const links = tab.locator('main article a[href*="/dziennik?"]').filter({ visible: true });
    return profileName ? links.and(tab.getByRole('link', { name: profileName, exact: true })) : links;
  };
  const chooser = await findPage(context, profile);
  await profile(chooser).click();
  return findPage(context, tab => action(tab, 'Oceny'));
}

async function visibleText(locator) {
  return compact(await locator.innerText({ timeout: 5000 }));
}

export async function readGrades(page, period) {
  const panel = page.getByRole('tabpanel', { name: /^Okres [12]$/ }).filter({ visible: true });
  const table = panel.locator('table').filter({ visible: true });
  await table.getByRole('columnheader', { name: 'Oceny bieżące', exact: true }).waitFor();
  await table.locator('tbody .grades__subject:visible').first().waitFor();
  const events = [];
  for (const row of await table.locator('tbody tr:visible').all()) {
    const subjectLabel = row.locator('.grades__subject .right-gap');
    const buttons = row.locator('.wider--oceny .grades__button__one-grade:visible');
    if (!await buttons.count()) continue;
    const subject = await visibleText(subjectLabel);
    for (const button of await buttons.all()) {
      const grade = await visibleText(button.locator('.grades__button__content'));
      if (!subject || !grade) throw new MonitorError('Не удалось прочитать предмет или оценку.');
      events.push({
        identity: ['grade', period, subject, grade],
        message: `Новая оценка в eduVULCAN\n${subject} · ${grade}`,
      });
    }
  }
  return events;
}

export function lessonDate(weekStart, offset) {
  const start = new Date(`${weekStart}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(weekStart) || Number.isNaN(+start) ||
      start.toISOString().slice(0, 10) !== weekStart || start.getUTCDay() !== 1) {
    throw new MonitorError('Не удалось определить начало недели расписания.');
  }
  start.setUTCDate(start.getUTCDate() + offset);
  return start.toISOString().slice(0, 10);
}

export async function readSchedule(page) {
  const root = page.locator('.timetable__grid:visible');
  await root.waitFor();
  // The grid renders dates before the asynchronous lesson request finishes.
  await page.waitForLoadState('networkidle', { timeout: 15000 });
  await delay(1200);
  const columns = await root.locator('.column:visible').all();
  if (columns.length < 5 || columns.length > 7) throw new MonitorError('Расписание показало неожиданное число дней.');
  const weekStart = await page.getByLabel('Data od', { exact: true }).inputValue();
  const events = [];
  for (const [index, column] of columns.entries()) {
    const date = lessonDate(weekStart, index);
    const day = await visibleText(column.locator('.column__header .day__number'));
    if (!/^\d{1,2}$/.test(day) || Number(day) !== Number(date.slice(-2))) {
      throw new MonitorError('Дата в колонке расходится с диапазоном расписания.');
    }
    const cards = column.locator('.plan-position:visible');
    for (const card of await cards.all()) {
      if (!await card.getByText(cancellation).filter({ visible: true }).count()) continue;
      const subject = await visibleText(card.locator('.position__lesson__subject'));
      const time = await visibleText(card.locator('.position__lesson__hours'));
      if (!subject || !/^\d{1,2}:\d{2}\s*[-–—]\s*\d{1,2}:\d{2}$/u.test(time)) {
        throw new MonitorError('В карточке отмены не распознаны время или предмет.');
      }
      const summary = `${date} · ${time} · ${subject}`;
      events.push({
        identity: ['cancelled', date, time.replace(/\s/gu, '').replace(/[–—]/gu, '-'), subject],
        summary,
        message: `Урок отменён\n${summary}`,
      });
    }
  }
  const markers = await root.getByText(cancellation).filter({ visible: true }).count();
  if (markers !== events.length) throw new MonitorError('Не все метки отмены удалось связать с карточками.');
  return events;
}

async function readBothPeriods(page) {
  const yearMonth = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Europe/Warsaw', year: 'numeric', month: '2-digit',
  }).format(new Date());
  const [year, month] = yearMonth.split('-').map(Number);
  const schoolYear = year - Number(month < 9);
  const grades = [];
  for (const period of [1, 2]) {
    const tab = page.getByRole('tab', { name: `Okres ${period}`, exact: true });
    await tab.click();
    grades.push(...await readGrades(page, [schoolYear, period]));
  }
  return grades;
}

async function readTwoWeeks(page) {
  const cancellations = await readSchedule(page);
  const input = page.getByLabel('Data od', { exact: true });
  const next = lessonDate(await input.inputValue(), 7);
  await action(page, 'Następny tydzień').click();
  for (let attempt = 0; attempt < 30; attempt++) {
    if (await input.inputValue() === next) return [...cancellations, ...await readSchedule(page)];
    await delay(250);
  }
  throw new MonitorError('Не удалось открыть следующую неделю расписания.');
}

async function checkDiary(context) {
  const diary = await login(context);
  await action(diary, 'Oceny').click();
  const grades = await readBothPeriods(diary);
  await action(diary, 'Plan zajęć').click();
  return [grades, await (mode === 'test-week' ? readSchedule(diary) : readTwoWeeks(diary))];
}
async function diagnose(context) {
  const page = await context.newPage();
  await page.goto(loginUrl, { waitUntil: 'domcontentloaded' });
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    await terminal.question('Войдите вручную и откройте «Oceny». Нажмите Enter здесь. ');
    const grades = await readBothPeriods(context.pages().at(-1)).catch(() => null);
    console.log(grades ? `Оценок распознано: ${grades.length}.` : 'Не удалось прочитать таблицы учебных периодов.');

    await terminal.question('Откройте «Plan zajęć». Нажмите Enter здесь. ');
    const plan = context.pages().at(-1);
    const markers = await plan.getByText(cancellation).filter({ visible: true }).count();
    console.log(`Видимых меток ODWOŁANE: ${markers}.`);
    const cancellations = await readTwoWeeks(plan);
    console.log(`Отмен распознано: ${cancellations.length}.`);
    if (!grades) throw new MonitorError('Диагностика оценок не завершена.');
  } finally {
    terminal.close();
  }
}

async function main() {
  if (!['live', 'preview', 'test-week'].includes(mode)) throw new MonitorError('Неизвестный режим запуска.');
  if (mode !== 'preview' && !diagnostic && process.env.GITHUB_ACTIONS !== 'true') {
    throw new MonitorError('Отправка доступна только в GitHub Actions.');
  }

  let stage = 'Запуск Chromium';
  const browser = await chromium.launch({ headless: !diagnostic, channel: settings.CHROMIUM_CHANNEL || undefined });
  try {
    const context = await browser.newContext({ locale: 'pl-PL', timezoneId: 'Europe/Warsaw' });
    stage = 'Чтение дневника';
    if (diagnostic) return await diagnose(context);

    const [grades, cancellations] = await checkDiary(context);
    console.log(`Оценок: ${grades.length}. Отмен: ${cancellations.length}.`);
    if (mode === 'preview') return;

    stage = 'Telegram';
    const send = await telegramSender();
    if (mode === 'test-week') {
      const summary = cancellations.map(event => event.summary).join('\n');
      await send(`Тест eduVULCAN · Отмены на этой неделе\n\n${summary || 'Отменённых уроков нет.'}`);
      console.log('Telegram подтвердил отправку тестового сообщения.');
      return;
    }

    stage = 'Состояние и уведомления';
    const result = await publish([...grades, ...cancellations], required('STATE_KEY'), githubStore(), send);
    console.log(result.baseline ? 'Исходное состояние сохранено.' : `Уведомлений отправлено: ${result.sent}.`);
  } catch (error) {
    // Playwright errors can include selectors, account names and page content.
    const details = error instanceof MonitorError ? error.message : '';
    console.error(`${stage}. ${details || 'Проверьте текущий экран, доступ и настройки селекторов.'}`);
    process.exitCode = 1;
  } finally {
    await browser.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(() => {
  console.error('Не удалось запустить Chromium. Проверьте установку браузера Playwright.');
  process.exitCode = 1;
});
