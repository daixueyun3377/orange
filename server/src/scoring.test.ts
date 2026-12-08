import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Job } from './domain.js'
import { grade } from './scoring.js'

test('模型评分只接受分值范围内且能在候选人回答中找到的依据', async (t) => {
  const job: Job = {
    title: '评分测试',
    description: '',
    stages: [],
    questionnaire: [],
    oral: [{ id: 'shared', text: '通用题', rubric: '通用规则', followUp: '', points: 5 }],
    videoQuestions: [
      { id: 'valid', text: '第一题', rubric: '按事实给分', followUp: '', points: 10 },
      { id: 'invalid', text: '第二题', rubric: '按事实给分', followUp: '', points: 20 },
    ],
    phoneQuestions: [
      { id: 'phone', text: '电话题', rubric: '逐项核对退款条件', followUp: '', points: 30 },
    ],
  }
  const existing = process.env.DASHSCOPE_API_KEY
  process.env.DASHSCOPE_API_KEY = 'local-fixture-key'
  t.after(() => {
    if (existing === undefined) delete process.env.DASHSCOPE_API_KEY
    else process.env.DASHSCOPE_API_KEY = existing
  })
  const fixtures = [
    [
      { id: 'valid', score: 8, evidence: '核对了订单', reason: '提供了实际处理过程' },
      { id: 'invalid', score: 20, evidence: '从未说过的证据', reason: '无法复核' },
    ],
    [{ id: 'phone', score: 22, evidence: '说明退款条件', reason: '符合电话题标准' }],
  ]
  const requests: Record<string, unknown>[][] = []
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const { messages } = JSON.parse(init.body as string)
    const { questions } = JSON.parse(messages[1].content)
    requests.push(questions)
    return Response.json({
      choices: [
        {
          message: {
            content: JSON.stringify({
              scores: fixtures[requests.length - 1],
            }),
          },
        },
      ],
    })
  })
  const result = await grade(job, 'video', {
    status: 'submitted',
    turns: [{ id: 'u1', role: 'candidate', text: '我核对了订单，再通知了客户。' }],
  })
  assert.deepEqual(
    result.scores.map((score) => score.score),
    [8, null],
  )
  assert.equal(result.pending, true)
  assert.equal(result.source, 'model')
  const phone = await grade(job, 'phone', {
    status: 'submitted',
    answers: { phone: '我会向客户说明退款条件。' },
  })
  assert.deepEqual(requests.map((questions) => questions.map(({ id, rubric, points }) => [id, rubric, points])), [
    [['valid', '按事实给分', 10], ['invalid', '按事实给分', 20]],
    [['phone', '逐项核对退款条件', 30]],
  ])
  assert.equal(phone.scores[0].score, 22)
})
