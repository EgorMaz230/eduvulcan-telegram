import assert from 'node:assert/strict';
import test from 'node:test';
import { publish } from './delivery.mjs';
import { lessonDate, readGrades, readSchedule } from './monitor.mjs';
import { chromium } from 'playwright';

test('baseline, duplicate records, retries and missing records', async () => {
  let saved = null;
  const store = {
    load: async () => saved,
    save: async state => { saved = structuredClone(state); },
  };
  const make = text => ({ identity: ['grade', text], message: text });
  const a = make('Математика 5');
  const b = make('Польский 4');
  const c = make('Физика 5');
  const messages = [];
  const send = async text => { messages.push(text); };

  assert.deepEqual(await publish([a], 'fixture', store, send), { baseline: true, sent: 0 });
  assert.deepEqual(messages, []);
  assert.doesNotMatch(JSON.stringify(saved), /Математика/);

  await assert.rejects(publish([a, a, b], 'fixture', store, async text => {
    if (text === b.message) throw new Error('Rejected');
    await send(text);
  }), /Rejected/);
  assert.deepEqual(messages, [a.message]);

  await publish([a, a, b, c], 'fixture', store, send);
  await publish([], 'fixture', store, send);
  await publish([a, a, b, c], 'fixture', store, send);
  assert.deepEqual(messages, [a.message, b.message, c.message]);
});

test('week columns use the correct date across the New Year', () => {
  assert.equal(lessonDate('2026-12-28', 4), '2027-01-01');
  assert.equal(lessonDate('2026-12-28', 7), '2027-01-04');
  assert.throws(() => lessonDate('2026-12-29', 1));
  assert.throws(() => lessonDate('2026-02-30', 1));
});

test('reads distinct grades and cancellations in a synthetic diary', async () => {
  const browser = await chromium.launch({ channel: process.env.CHROMIUM_CHANNEL || undefined });
  try {
    const page = await browser.newPage();
    const columns = [28, 29, 30, 31, 1].map((day, index) => `
      <div class="column">
        <h2 class="column__header"><span class="day__number">${day}</span></h2>
        ${index === 4 ? `<div class="plan-position">
          <span class="position__lesson__hours">09:15 – 10:00</span>
          <span class="position__lesson__subject">Matematyka</span>
          <span>Odwołane</span>
        </div>` : ''}
      </div>
    `).join('');
    await page.setContent(`
      <section role="tabpanel" aria-label="Okres 1">
        <table>
          <thead><tr><th>Przedmiot</th><th>Oceny bieżące</th></tr></thead>
          <tbody><tr>
            <td><div class="grades__subject"><span class="right-gap">Matematyka</span></div></td>
            <td class="wider--oceny">
              <button class="grades__button__one-grade"><span class="grades__button__content">5</span></button>
              <button class="grades__button__one-grade"><span class="grades__button__content">4+</span></button>
            </td>
          </tr></tbody>
        </table>
      </section>
      <input type="date" aria-label="Data od" value="2026-12-28">
      <section class="timetable__grid">${columns}</section>
    `);

    const grades = await readGrades(page, [2026, 1]);
    assert.deepEqual(grades.map(grade => grade.identity.slice(2)), [['Matematyka', '5'], ['Matematyka', '4+']]);
    const events = await readSchedule(page);
    assert.deepEqual(events.map(event => event.identity), [['cancelled', '2027-01-01', '09:15-10:00', 'Matematyka']]);
    await page.locator('.timetable__grid').evaluate(root => root.insertAdjacentHTML('beforeend', '<span>ODWOŁANE</span>'));
    await assert.rejects(readSchedule(page), /Не все метки/);
  } finally {
    await browser.close();
  }
});
