import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const read = name => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');
const bank = JSON.parse(read('questions.json'));
const config = JSON.parse(read('config.json'));

function quiz() {
  const store = new Map();
  const removed = [];
  let now = 0;
  const app = runInNewContext(`${read('app.js')}
    ({state, dom, window, prepareSelectedQuestions, updateReviews, loadReviews, getTimeLimit,
      clearHistory, renderHistory, computeResults, renderStrengthsAndWeaknesses})`, {
    document: { addEventListener() {} },
    window: { localStorage: {
      getItem: key => store.get(key),
      setItem: (key, value) => store.set(key, value),
      removeItem: key => { removed.push(key); store.delete(key); }
    }, confirm: () => true, clearTimeout() {}, setTimeout() { return 1; } },
    Date: { now: () => now }
  });
  app.removed = removed;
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

test('subject labels require four answers, while scores still count skipped questions', () => {
  const app = quiz();
  app.dom.strengthsWeaknesses = {};
  const questions = bank.statistics.slice(0, 4).map(q => ({ ...q, category: 'statistics' }));
  app.state.selectedQuestions = questions;
  const render = () => {
    const results = app.computeResults();
    app.renderStrengthsAndWeaknesses(results.categoryBreakdown);
    return app.dom.strengthsWeaknesses.innerHTML;
  };
  assert.doesNotMatch(render(), /Focus Areas/);
  for (const q of questions.slice(0, 3)) app.state.answers.set(q.id, q.correctAnswer);
  assert.equal(app.computeResults().percentage, 75);
  assert.doesNotMatch(render(), /Strength Areas/);
  app.state.answers.set(questions[3].id, (questions[3].correctAnswer + 1) % 4);
  assert.match(render(), /Statistics \(75%\)/);
  app.state.answers.set(questions[0].id, (questions[0].correctAnswer + 1) % 4);
  assert.match(render(), /Focus Areas[\s\S]*Statistics \(50%\)/);
});

test('general modes balance subjects and difficulty without losing answer keys', () => {
  const app = quiz();
  for (const key of ['foundational', 'intermediate', 'advanced', 'expert', 'mixed']) {
    const preset = config.presets[key];
    const sample = app.select(key);
    assert.equal(sample.length, 10);
    assert.equal(new Set(sample.map(q => q.id)).size, sample.length);
    const counts = Object.keys(bank).map(k => sample.filter(q => q.category === k).length);
    assert.ok(Math.max(...counts) - Math.min(...counts) <= 1);
    for (const q of sample) {
      const source = bank[q.category].find(item => item.id === q.id);
      assert.equal(q.options[q.correctAnswer], source.options[source.correctAnswer]);
      assert.ok(preset.difficultyMix[q.difficulty] > 0);
    }
    const challenges = sample.map(q => ['hard', 'expert'].includes(q.difficulty) ? 'H' : '.').join('');
    assert.doesNotMatch(challenges, /HHH/);
    assert.ok(!sample.some((q, i) => q.difficulty === 'expert' && sample[i + 1]?.difficulty === 'expert'));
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
  app.dom.specialistTier = { value: 'foundational' };
  app.dom.caseChoice = { value: '' };
  const sample = app.select('specialist');
  assert.equal(sample.length, 10);
  assert.ok(sample.every(q => ['easy', 'medium'].includes(q.difficulty)));
  assert.match(app.computeResults().presetLabel, /Foundational/);
  app.dom.specialistTier.value = 'expert';
  const harder = app.select('specialist');
  assert.equal(harder.filter(q => q.difficulty === 'expert').length, 4);
  assert.match(app.computeResults().presetLabel, /Expert/);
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

test('weakness review retains due custom questions with missing or unrecognised tiers', () => {
  const app = quiz();
  const questions = [bank.statistics[0], ...[undefined, 'legacy'].map((difficulty, i) => ({
    ...bank.statistics[i + 1], id: `admin-${i}`, difficulty
  }))];
  app.state.questions = { statistics: questions };
  for (const q of questions) app.state.reviews.set(q.id, { due: 0, step: 0 });
  const review = app.select('weakness');
  assert.equal(review.length, questions.length);
  assert.deepEqual(new Set(review.map(q => q.id)), new Set(questions.map(q => q.id)));
});

test('weakness review caps the round at the ten oldest due items', () => {
  const app = quiz();
  const due = [...bank.statistics.slice(0, 6), ...bank.regression.slice(0, 6)];
  due.forEach((q, i) => app.state.reviews.set(q.id, { due: i - 12, step: 0 }));
  const review = app.select('weakness');
  assert.deepEqual(new Set(review.map(q => q.id)), new Set(due.slice(0, 10).map(q => q.id)));
});

test('misses persist, return after 1, 3 and 7 days, then retire', () => {
  const app = quiz();
  const [first, second] = app.select('foundational');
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

test('saved review-only data stays visible and can be cleared without attempts', () => {
  const toggles = [];
  const app = quiz();
  app.state.reviews.set('missed-item', { step: 0, due: 0 });
  app.dom.historySection = { classList: { add: name => toggles.push(name), remove: name => toggles.push(`!${name}`) } };
  app.dom.historySummary = { textContent: '' };
  app.dom.historyStats = { innerHTML: '' };
  app.dom.historyDetails = { classList: { add: name => toggles.push(name), remove: name => toggles.push(`!${name}`) } };
  app.dom.historyBody = { innerHTML: '' };
  app.dom.clearHistoryBtn = { textContent: '' };
  app.dom.specialist = { classList: { toggle() {} } };
  app.dom.specialistTier = {};
  app.dom.caseChoice = { value: '' };
  app.dom.startBtn = {};
  app.dom.configSummary = {};
  app.dom.welcomeHeading = { focus() {} };
  app.dom.announcer = { textContent: '' };
  app.state.activeQuestionCounts = {};
  app.state.config.showHistory = true;
  app.state.history = [];
  app.window.confirm = () => true;
  app.state.reviews = new Map([['missed-item', { step: 0, due: 0 }]]);
  app.renderHistory();
  assert.equal(app.dom.historySummary.textContent, '1 question scheduled for review.');
  assert.equal(app.dom.clearHistoryBtn.textContent, 'Clear saved reviews');
  app.clearHistory();
  assert.equal(app.state.reviews.size, 0);
  assert.ok(app.removed.includes('ds-quiz:attempts:v1'));
  assert.ok(app.removed.includes('ds-quiz:review:v1'));
  assert.ok(toggles.includes('hidden'));
});
