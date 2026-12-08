import 'reflect-metadata'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import test from 'node:test'
import type { AddressInfo } from 'node:net'
import { createApp } from './main.js'
import { Store } from './store.js'
import type { InterviewState, Job } from './domain.js'
import { hash } from './security.js'

const account = { tenant: 'orange-demo', username: 'qa-' + randomUUID(), password: 'OrangeTesting123!' }
const second = { tenant: 'other-tenant', username: 'other-' + randomUUID(), password: 'OtherTesting123!' }
process.env.ORANGE_ADMINS = JSON.stringify([account, second])

const job: Job = {
  title: '测试岗位',
  description: '',
  stages: [
    { channels: ['questionnaire'], mode: 'all' },
    { channels: ['video', 'phone'], mode: 'any' },
  ],
  questionnaire: [
    {
      id: 'q1',
      text: '请选择正确答案',
      type: 'single',
      options: ['一', '二'],
      answer: '二',
      rubric: '',
      points: 10,
    },
    {
      id: 'q2',
      text: '请说明原因',
      type: 'text',
      options: [],
      answer: '',
      rubric: '回答需有原因',
      points: 15,
    },
  ],
  oral: [
    { id: 'o1', text: '请描述你的经验', followUp: '可以问结果', rubric: '给出实际结果和证据', points: 20 },
  ],
}

test('HTTP 面试流程、岗位版本冻结、三种渠道和人工复核', async (t) => {
  const db = new Store(process.env.ORANGE_TEST_MYSQL_URL || '', ':memory:')
  const { app, orange } = await createApp(db)
  await app.listen(0, '127.0.0.1')
  t.after(async () => {
    await app.close()
    await db.close()
  })
  const base = 'http://127.0.0.1:' + (app.getHttpServer().address() as AddressInfo).port + '/api/'
  async function call(
    path: string,
    options: {
      token?: string
      body?: unknown
      method?: string
      expect?: number
      headers?: Record<string, string>
    } = {},
  ) {
    const response = await fetch(base + path, {
      method: options.method || (options.body === undefined ? 'GET' : 'POST'),
      headers: {
        'content-type': 'application/json',
        ...(options.token ? { authorization: 'Bearer ' + options.token } : {}),
        ...options.headers,
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    })
    const data = await response.json()
    if (options.expect) assert.equal(response.status, options.expect, JSON.stringify(data))
    else assert.ok(response.ok, JSON.stringify(data))
    return data
  }
  const admin = (await call('admin/login', { body: account })).token
  const other = (await call('admin/login', { body: second })).token
  const created = await call('admin/jobs', { token: admin, body: job })
  const id = created.id
  await call('admin/jobs/' + id + '/publish', { method: 'POST', token: other, expect: 404 })
  await call('admin/jobs/' + id + '/publish', { method: 'POST', token: admin })
  const issue = (candidate: string) =>
    call('admin/jobs/' + id + '/invitations', { token: admin, body: { candidate } })
  const open = (url: string) => new URLSearchParams(new URL(url).hash.slice(1)).get('invite')
  const invitation = await issue('视频候选人')
  const phoneInvite = await issue('电话候选人')
  const videoQuestions = [
    { id: 'v1', text: '演示如何核对订单', followUp: '追问核对顺序', rubric: '核对项齐全', points: 12 },
  ]
  const phoneQuestions = [
    { id: 'p1', text: '模拟沟通退款方案', followUp: '追问到账时间', rubric: '承诺清楚且可兑现', points: 25 },
  ]
  await call('admin/jobs/' + id, {
    token: admin,
    method: 'PUT',
    body: {
      ...job,
      title: '改过的岗位',
      questionnaire: [{ ...job.questionnaire[0], answer: '一' }, job.questionnaire[1]],
      stages: [{ channels: ['video', 'phone'], mode: 'all' }],
      videoQuestions,
      phoneQuestions,
    },
  })
  assert.equal((await call('admin/jobs/' + id + '/publish', { method: 'POST', token: admin })).version, 2)

  await t.test('邀请只兑换一次、C 端不暴露答案且按原版本计分', async () => {
    const invite = open(invitation.url)
    const redemptions = await Promise.all(
      [0, 1].map(() =>
        fetch(base + 'candidate/session', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ invite }),
        }),
      ),
    )
    assert.deepEqual(redemptions.map((response) => response.status).sort(), [200, 401])
    const session = await redemptions.find((response) => response.ok)!.json()
    const token = session.token
    const snapshot = await call('candidate/assessment', { token })
    assert.equal(snapshot.title, job.title)
    assert.equal(snapshot.version, 1)
    assert.deepEqual(snapshot.available, ['questionnaire'])
    assert.equal('answer' in snapshot.questionnaire[0], false)
    assert.equal('rubric' in snapshot.questionnaire[0], false)
    await call('admin/interviews/' + invitation.id, { token, expect: 401 })
    await call('admin/interviews/' + invitation.id, { token: other, expect: 404 })
    await call('candidate/video/start', { token, body: { consent: true }, expect: 409 })
    await call('candidate/questionnaire', {
      token,
      body: { answers: { q1: '非法选项', q2: '回答' } },
      expect: 400,
    })
    const next = await call('candidate/questionnaire', {
      token,
      body: { answers: { q1: '二', q2: '先确认进度，再明确下次更新时间。' } },
    })
    assert.deepEqual(next.available, ['video', 'phone'])
    await orange.tick()
    const report = await call('admin/interviews/' + invitation.id, { token: admin })
    assert.equal(report.steps.questionnaire.scores[0].score, 10)
    assert.equal(report.steps.questionnaire.scores[1].score, null)

    const started = await call('candidate/video/start', { token, body: { consent: true } })
    assert.equal(started.mode, 'demo')
    assert.equal('rubric' in started.questions[0], false)
    await call('candidate/phone/schedule', {
      token,
      body: { phone: '13800138000', consent: true, immediate: true },
      expect: 409,
    })
    const complete = await call('candidate/video/finish', {
      token,
      body: { answers: { o1: '我跟进了一个项目，最终按时交付。' } },
    })
    assert.equal(complete.done, true)
    await orange.tick()
    const video = await call('admin/interviews/' + invitation.id + '/video/review', {
      token: admin,
      body: { scores: { o1: 16 }, note: '已核对回答' },
    })
    assert.equal(video.steps.video.status, 'completed')
    assert.equal(video.steps.video.total, 16)
    assert.equal(video.steps.video.turns.length, 2)
  })

  await t.test('电话预约、未接、改约到接通和评分', async () => {
    const session = await call('candidate/session', { body: { invite: open(phoneInvite.url) } })
    const token = session.token
    await call('candidate/questionnaire', { token, body: { answers: { q1: '二', q2: '及时沟通' } } })
    await call('candidate/phone/schedule', {
      token,
      body: { phone: '13800138000', immediate: true },
      expect: 400,
    })
    const schedule = () =>
      call('candidate/phone/schedule', {
        token,
        body: { phone: '13800138000', immediate: true, consent: true },
      })
    assert.equal((await schedule()).states.phone, 'scheduled')
    await orange.tick()
    await orange.tick()
    assert.equal((await call('candidate/assessment', { token })).states.phone, 'calling')
    assert.equal(
      (await call('candidate/phone/simulate', { token, body: { action: 'missed' } })).states.phone,
      'missed',
    )
    await schedule()
    await orange.tick()
    assert.equal(
      (await call('candidate/phone/simulate', { token, body: { action: 'questions' } })).questions.length,
      1,
    )
    const result = await call('candidate/phone/simulate', {
      token,
      body: { action: 'answer', answers: { o1: '项目验收通过，客户反馈满意。' } },
    })
    assert.equal(result.done, true)
    await orange.tick()
    const report = await call('admin/interviews/' + phoneInvite.id, { token: admin })
    assert.equal(report.steps.phone.attempts, 2)
    assert.equal(report.steps.phone.status, 'review')
    assert.equal(report.steps.phone.turns[1].role, 'candidate')
    const newInvite = await call('admin/interviews/' + phoneInvite.id + '/invitation', {
      token: admin,
      method: 'POST',
    })
    await call('candidate/assessment', { token, expect: 401 })
    const renewed = await call('candidate/session', { body: { invite: open(newInvite.url) } })
    assert.equal((await call('candidate/assessment', { token: renewed.token })).done, true)
  })

  await t.test('同一岗位的视频和电话分别提问、校验答案、计分和接受人工复核', async () => {
    const draft = (await call('admin/jobs', { token: admin })).find((item: { id: string }) => item.id === id)
    assert.deepEqual(draft.videoQuestions, videoQuestions)
    assert.deepEqual(draft.phoneQuestions, phoneQuestions)

    const empty = await call('admin/jobs', {
      token: admin,
      body: { ...job, stages: [{ channels: ['video', 'phone'], mode: 'all' }], videoQuestions, phoneQuestions: [] },
    })
    const invalid = await call('admin/jobs/' + empty.id + '/publish', { method: 'POST', token: admin, expect: 400 })
    assert.match(invalid.message, /电话面试.*题目/)

    const invitation = await issue('视频和电话独立题库')
    const { token } = await call('candidate/session', { body: { invite: open(invitation.url) } })
    const snapshot = await call('candidate/assessment', { token })
    assert.equal(snapshot.version, 2)
    assert.deepEqual(snapshot.available, ['video', 'phone'])
    assert.equal(snapshot.phoneQuestions, undefined)
    assert.equal(snapshot.videoQuestions, undefined)

    const started = await call('candidate/video/start', { token, body: { consent: true } })
    assert.deepEqual(started.questions, [{ id: 'v1', text: videoQuestions[0].text, followUp: videoQuestions[0].followUp }])
    await call('candidate/video/finish', { token, body: { answers: { p1: '错用电话题' } }, expect: 400 })
    const video = await call('candidate/video/finish', { token, body: { answers: { v1: '按订单号核对商品和金额' } } })
    assert.equal(video.done, false)

    await call('candidate/phone/schedule', {
      token,
      body: { phone: '13800138000', immediate: true, consent: true },
    })
    await orange.tick()
    await orange.tick()
    const startedPhone = await call('candidate/phone/simulate', { token, body: { action: 'questions' } })
    assert.deepEqual(startedPhone.questions, [{ id: 'p1', text: phoneQuestions[0].text, followUp: phoneQuestions[0].followUp }])
    await call('candidate/phone/simulate', {
      token, body: { action: 'answer', answers: { v1: '错用视频题' } }, expect: 400,
    })
    const phone = await call('candidate/phone/simulate', {
      token, body: { action: 'answer', answers: { p1: '请确认方案，我会告知预计退款时间' } },
    })
    assert.equal(phone.done, true)
    await orange.tick()

    const endpoint = 'admin/interviews/' + invitation.id
    const report = await call(endpoint, { token: admin })
    assert.deepEqual(report.steps.video.scores.map(({ questionId, max }: { questionId: string; max: number }) => [questionId, max]), [['v1', 12]])
    assert.deepEqual(report.steps.phone.scores.map(({ questionId, max }: { questionId: string; max: number }) => [questionId, max]), [['p1', 25]])
    await call(endpoint + '/video/review', { token: admin, body: { scores: { v1: 13 }, note: '超过视频满分' }, expect: 400 })
    await call(endpoint + '/video/review', { token: admin, body: { scores: { v1: 10 }, note: '已复核视频' } })
    const reviewed = await call(endpoint + '/phone/review', { token: admin, body: { scores: { p1: 21 }, note: '已复核电话' } })
    assert.equal(reviewed.steps.video.total, 10)
    assert.equal(reviewed.steps.phone.total, 21)
  })

  await t.test('云回调核验凭证、正确解析发言人并去重', async () => {
    process.env.IMS_CALLBACK_SECRET = 'fixture-ims-callback-secret-long'
    process.env.AICCS_CALLBACK_SECRET = 'fixture-aiccs-callback-secret-long'
    const fixture = await issue('模拟回调')
    const videoProvider = randomUUID()
    const phoneRef = randomUUID().replaceAll('-', '').slice(0, 14)
    const fixtureState: InterviewState = {
      video: { status: 'in_progress', providerId: videoProvider, turns: [] },
      phone: { status: 'calling', reference: phoneRef, attempts: 1 },
    }
    await db.run(
      'UPDATE interviews SET state = ?, video_provider = ?, phone_ref = ? WHERE id = ?',
      JSON.stringify(fixtureState),
      videoProvider,
      phoneRef,
      fixture.id,
    )
    const event = {
      instanceId: videoProvider,
      event: 'chat_record',
      timestamp: '2026-12-08T10:00:00Z',
      data: { role: 'user', text: '回调内容', sentence_id: 1 },
    }
    await call('callbacks/ims', { body: event, expect: 401 })
    for (const _ of [1, 2])
      await call('callbacks/ims', {
        headers: { authorization: process.env.IMS_CALLBACK_SECRET },
        body: event,
      })
    await call('callbacks/aiccs/' + process.env.AICCS_CALLBACK_SECRET, {
      body: [{ out_id: phoneRef, call_id: 'test-call', duration: 0 }],
    })
    const report = await call('admin/interviews/' + fixture.id, { token: admin })
    assert.equal(report.steps.video.turns.length, 1)
    assert.equal(report.steps.video.turns[0].role, 'candidate')
    assert.equal(report.steps.phone.status, 'missed')
    delete process.env.IMS_CALLBACK_SECRET
    delete process.env.AICCS_CALLBACK_SECRET
  })

  await t.test('在线语音使用电话题库，无需号码，IMS 回调只归入该渠道', async (online) => {
    const { id: jobId } = await call('admin/jobs', {
      token: admin, body: {
        ...job, title: '在线语音', stages: [{ channels: ['phone'], mode: 'all' }],
        phoneTransport: 'online', candidateFaq: '工作地点在杭州', phoneQuestions,
      },
    })
    await call('admin/jobs/' + jobId + '/publish', { token: admin, method: 'POST' })
    const invite = async (candidate: string) => call('admin/jobs/' + jobId + '/invitations', { token: admin, body: { candidate } })
    const first = await invite('网络语音候选人')
    const { token } = await call('candidate/session', { body: { invite: open(first.url) } })
    const snapshot = await call('candidate/assessment', { token })
    assert.equal(snapshot.phoneTransport, 'online')
    assert.equal(snapshot.phoneAnalysis, false)
    assert.deepEqual(snapshot.phone, {})
    await call('candidate/phone/schedule', { token, body: { phone: '13800138000', consent: true, immediate: true }, expect: 409 })
    await call('candidate/phone/start', { token, body: {}, expect: 400 })
    const started = await call('candidate/phone/start', { token, body: { consent: true } })
    assert.deepEqual(started.questions, [{ id: 'p1', text: phoneQuestions[0].text, followUp: phoneQuestions[0].followUp }])
    assert.equal((await call('candidate/phone/finish', { token, body: { answers: { p1: '为客户说明退款安排' } } })).done, true)
    await orange.tick()
    const onlineReport = await call('admin/interviews/' + first.id, { token: admin })
    assert.equal(onlineReport.steps.phone.max, 25)
    assert.equal(onlineReport.steps.video, undefined)

    const live = await invite('网络语音回调候选人')
    const liveToken = (await call('candidate/session', { body: { invite: open(live.url) } })).token
    const instanceId = randomUUID()
    const secret = 'local-ims-online-callback-fixture'
    const variables = {
      IMS_CALLBACK_SECRET: secret, IMS_AGENT_ID: 'fixture-agent',
      ALIBABA_CLOUD_ACCESS_KEY_ID: 'local-fixture-key', ALIBABA_CLOUD_ACCESS_KEY_SECRET: 'local-fixture-secret',
    }
    const previous = Object.fromEntries(Object.keys(variables).map((key) => [key, process.env[key]]))
    Object.assign(process.env, variables)
    online.after(() => {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    })
    const ice = createRequire(import.meta.url)('@alicloud/ice20201109').default
    const restartedId = randomUUID()
    let starts = 0
    online.mock.method(ice.prototype, 'generateAIAgentCall', async (request: {
      AIAgentId: string
      agentConfig: { llmConfig: { llmSystemPrompt: string; llmHistory?: { content: string }[] } }
    }) => {
      assert.equal(request.AIAgentId, 'fixture-agent')
      const prompt = request.agentConfig.llmConfig.llmSystemPrompt
      assert.ok(prompt.includes(phoneQuestions[0].text))
      assert.ok(prompt.includes('工作地点在杭州'))
      assert.ok(!prompt.includes(videoQuestions[0].text))
      if (starts++) {
        assert.equal(request.agentConfig.llmConfig.llmHistory?.[0].content, '网络语音回答')
        return { body: { instanceId: restartedId, token: 'new-token', userId: 'candidate', AIAgentUserId: 'agent', channelId: 'channel' } }
      }
      return { body: { instanceId, token: 'media-token', userId: 'candidate', AIAgentUserId: 'agent', channelId: 'channel' } }
    })
    const stop = online.mock.method(ice.prototype, 'stopAIAgentInstance', async () => ({}))
    const startedLive = await call('candidate/phone/start', { token: liveToken, body: { consent: true } })
    assert.equal(startedLive.instanceId, instanceId)
    const [route] = await db.rows<{ phone_ref: string }>('SELECT phone_ref FROM interviews WHERE id = ?', live.id)
    assert.equal(route.phone_ref, 'i' + hash(instanceId).slice(0, 14))
    const payload = { instanceId, event: 'chat_record', data: { role: 'user', text: '网络语音回答', sentence_id: 1 } }
    await call('callbacks/ims', { body: payload, headers: { authorization: secret } })
    await call('callbacks/ims', { body: payload, headers: { authorization: secret } })
    const reconnected = await call('candidate/phone/start', { token: liveToken, body: { consent: true, reconnect: true } })
    assert.equal(reconnected.instanceId, restartedId)
    await call('candidate/phone/finish', { token: liveToken, body: {} })
    assert.equal(stop.mock.callCount(), 2)
    const report = await call('admin/interviews/' + live.id, { token: admin })
    assert.equal(report.steps.phone.turns.length, 1)
    assert.equal(report.steps.phone.turns[0].text, '网络语音回答')
    assert.equal(report.steps.video, undefined)
  })
})
