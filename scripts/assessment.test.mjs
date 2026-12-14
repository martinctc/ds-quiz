import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const read = name => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');
const bank = JSON.parse(read('questions.json'));
const config = JSON.parse(read('config.json'));

function quiz() {
  const store = new Map();
  let now = 0;
  const app = runInNewContext(`${read('app.js')}
    ({state, dom, prepareSelectedQuestions, updateReviews, loadReviews, getTimeLimit})`, {
    document: { addEventListener() {} },
    window: { localStorage: {
      getItem: key => store.get(key),
      setItem: (key, value) => store.set(key, value)
    } },
    Date: { now: () => now }
  });
  Object.assign(app.state, { questions: bank, config });
  app.advance = days => { now += days * 86400000; };
  app.select = key => {
    app.state.selectedPreset = key;
    app.state.activeQuestionCounts = null;
    app.prepareSelectedQuestions();
    return app.state.selectedQuestions;
  };
  return app;
}

test('general modes balance subjects and difficulty without losing answer keys', () => {
  const app = quiz();
  for (const key of ['quick', 'standard', 'full', 'expert']) {
    const preset = config.presets[key];
    const sample = app.select(key);
    assert.equal(sample.length, preset.totalQuestions);
    assert.equal(new Set(sample.map(q => q.id)).size, sample.length);
    const counts = Object.keys(bank).map(k => sample.filter(q => q.category === k).length);
    assert.ok(Math.max(...counts) - Math.min(...counts) <= 1);
    for (const q of sample) {
      const source = bank[q.category].find(item => item.id === q.id);
      assert.equal(q.options[q.correctAnswer], source.options[source.correctAnswer]);
      if (key === 'expert') assert.ok(['hard', 'expert'].includes(q.difficulty));
    }
    const mix = preset.difficultyMix || config.difficultyMix;
    for (const [level, weight] of Object.entries(mix)) {
      const actual = sample.filter(q => q.difficulty === level).length;
      assert.ok(Math.abs(actual - sample.length * weight / 100) < 1, `${key}: ${level} (${actual})`);
    }
  }
});

test('specialist limits subjects, preserves complete cases and shuffles feedback with options', () => {
  const app = quiz();
  app.dom.subjects = { querySelectorAll: () => [{ value: 'regression' }] };
  app.dom.specialistCount = { value: '20' };
  app.dom.caseChoice = { value: '' };
  const sample = app.select('specialist');
  assert.equal(sample.length, 20);
  assert.ok(sample.every(q => q.category === 'regression'));
  assert.equal(app.getTimeLimit(), null);
  const scenario = bank.regression.find(q => q.caseStudy && q.rationales).caseStudy;
  app.dom.caseChoice.value = scenario;
  const group = app.select('specialist');
  const original = bank.regression.filter(q => q.caseStudy === scenario);
  assert.equal(group.length, original.length);
  for (const q of group) {
    const source = original.find(item => item.id === q.id);
    q.options.forEach((text, i) => assert.equal(q.rationales[i], source.rationales[source.options.indexOf(text)]));
  }
});

test('misses persist, return after 1, 3 and 7 days, then retire', () => {
  const app = quiz();
  const [first, second] = app.select('quick');
  app.state.selectedQuestions = [first, second];
  app.state.answers.set(first.id, first.correctAnswer);
  app.updateReviews();
  app.state.reviews.clear();
  app.loadReviews();
  for (const days of [1, 3, 7, null]) {
    const due = app.select('weakness');
    assert.equal(due.length, 1);
    assert.equal(due[0].id, second.id);
    assert.equal(app.getTimeLimit(), null);
    app.state.answers.set(second.id, due[0].correctAnswer);
    app.updateReviews();
    assert.equal(app.select('weakness').length, 0);
    if (days) app.advance(days);
  }
  assert.equal(app.state.reviews.size, 0);
});
