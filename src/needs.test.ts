import assert from 'node:assert/strict'
import { test } from 'node:test'
import { headline, isAwake, needsOf, total } from './needs'

const NOW = 1000
const rows = (...ids: string[]) => ids.map(id => ({ id }))
const section = (over: Partial<Parameters<typeof needsOf>[0]['sections'][number]> = {}) =>
  ({ waiting: false, questions: [], tasks: [], snoozed: {}, ...over })

test('headline: plural and singular forms', () => {
  assert.equal(headline({ agents: 2, questions: 3, tasks: 1 }), '2 agents need you · 3 questions · 1 task')
  assert.equal(headline({ agents: 1, questions: 1, tasks: 2 }), '1 agent needs you · 1 question · 2 tasks')
})

test('headline leaves out a zero part, and is null when all are zero', () => {
  assert.equal(headline({ agents: 0, questions: 3, tasks: 0 }), '3 questions')
  assert.equal(headline({ agents: 1, questions: 0, tasks: 1 }), '1 agent needs you · 1 task')
  assert.equal(headline({ agents: 0, questions: 0, tasks: 0 }), null)
})

test('needsOf counts waiting sections, waiting others and open rows; total is the sum', () => {
  const needs = needsOf({
    sections: [section({ waiting: true, questions: rows('q1', 'q2') }), section({ tasks: rows('t1') })],
    others: [{ waiting: true }, { waiting: false }],
  }, NOW)
  assert.deepEqual(needs, { agents: 2, questions: 2, tasks: 1 })
  assert.equal(total(needs), 5)
})

test('a snoozed row does not count until its snooze ends', () => {
  const s = section({ questions: rows('q1', 'q2'), tasks: rows('t1'), snoozed: { q1: NOW + 1, q2: NOW, t1: NOW + 1 } })
  assert.equal(isAwake(s, 'q1', NOW), false)
  assert.equal(isAwake(s, 'q2', NOW), true, 'the snooze ends at its time')
  assert.deepEqual(needsOf({ sections: [s], others: [] }, NOW), { agents: 0, questions: 1, tasks: 0 })
  assert.deepEqual(needsOf({ sections: [s], others: [] }, NOW + 1), { agents: 0, questions: 2, tasks: 1 })
})
