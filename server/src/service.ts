import {
  BadRequestException,
  ConflictException,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common'
import { randomBytes, randomUUID } from 'node:crypto'
import {
  type InterviewState,
  type Job,
  type OralChannel,
  type OralQuestion,
  type ScoredChannel,
  type Step,
  type Turn,
  available,
  channels,
  scoredChannels,
  ensureAvailable,
  finished,
  interviewQuestions,
  oralAnswers,
  oralQuestions,
  questionnaireAnswers,
  record,
  str,
  validateJob,
} from './domain.js'
import { type Query, Store } from './store.js'
import { adminAccounts, demo, hash, hour, same, secret, token } from './security.js'
import { callPhone, createVideo, phoneLive, readPhoneTranscript, recordingPhone, stopVideo, videoLive } from './providers.js'
import { grade } from './scoring.js'
import { Media, type Upload } from './media.js'

type Admin = { tenant: string; username: string }
type JobRow = { id: string; tenant: string; draft: string; active_version: number }
type InterviewRow = {
  id: string
  tenant: string
  job_id: string
  job_version: number
  candidate: string
  candidate_phone: string | null
  created_at: number
  invite_until: number
  state: string
  revision: number
  config: string
}
const selectInterview =
  'SELECT i.*, v.config FROM interviews i JOIN job_versions v ON v.job_id = i.job_id AND v.version = i.job_version'
const parse = <T>(value: string): T => JSON.parse(value)
const current = (row: InterviewRow) => parse<InterviewState>(row.state)
const jobOf = (row: InterviewRow) => parse<Job>(row.config)
const publicOralQuestions = (questions: OralQuestion[]) =>
  questions.map(({ id, text, followUp }) => ({ id, text, followUp }))
const onlinePhoneRef = (providerId: string) => 'i' + hash(providerId).slice(0, 14)
const findChannel = (value: string): ScoredChannel => {
  if (!scoredChannels.includes(value as ScoredChannel)) throw new NotFoundException('面试渠道不存在')
  return value as ScoredChannel
}
const candidateUrl = () => process.env.CANDIDATE_URL || 'http://localhost:4101/'
const working = new Set<Step['status']>([
  'scheduled',
  'calling',
  'in_progress',
  'submitted',
  'awaiting_transcript',
])
const seconds = (n: number) => n * 1000
const allPhotosSaved = (job: Job, saved: string[]) =>
  job.media?.tasks.every((task) => task.kind !== 'photo' || saved.includes(task.id))

export class Orange {
  private accounts = adminAccounts()
  private busy = false
  private loginLimits = new Map<string, { count: number; until: number }>()

  readonly media: Media
  constructor(private readonly db: Store) {
    this.media = new Media(db)
  }

  private async confirmReferences(tenant: string, config: Job) {
    const references = new Set(config.media?.tasks.flatMap((task) => task.referenceId ? [task.referenceId] : []))
    for (const id of references) {
      if (!await this.media.verifyReference(tenant, id)) throw new BadRequestException('参考图不存在或不属于当前企业')
    }
  }

  async candidateReference(auth: string | undefined, id: string) {
    const row = await this.byCandidate(auth)
    const task = jobOf(row).media?.tasks.find((task) => task.id === id)
    if (!task?.referenceId) throw new NotFoundException('参考图不存在')
    return this.media.reference(row.tenant, task.referenceId)
  }

  async candidateMedia(auth: string | undefined, body: unknown, file?: Upload) {
    const row = await this.byCandidate(auth)
    const input = record(body)
    const mode = str(input.mode, '采集方式', 10)
    const id = str(input.taskKey, '拍摄任务', 64)
    const captureKey = str(input.captureKey, '素材编号', 100)
    const job = jobOf(row)
    const task = job.media?.tasks.find((task) => task.id === id)
    if (!task) throw new NotFoundException('拍摄任务不存在')
    if (task.kind === 'photo') {
      if (input.photoConsent !== 'true') throw new BadRequestException('请先同意上传照片')
    } else {
      const step = current(row).video
      if (step?.status !== 'in_progress' || !step.mediaConsentAt) throw new ConflictException('请先开始视频面试并同意采集短片')
    }
    if (!/^[a-zA-Z0-9_-]+$/.test(captureKey) || !['manual', 'auto'].includes(mode) || (mode === 'auto' && !task.pose))
      throw new BadRequestException('素材编号或采集方式无效')
    const staged = task.kind === 'photo' && job.stages.some((stage) => stage.channels.includes('photo'))
    const load = () => this.byCandidate(auth)
    const result = await this.media.upload(row.id, task, {
      key: captureKey, mode, duration: typeof input.durationMs === 'string' ? Number(input.durationMs) : undefined,
      poseEvidence: input.poseEvidence,
    }, file, staged ? () => this.update(load, (_row, state) => {
      if (finished(state.photo)) return false
      ensureAvailable(job, state, 'photo')
      if (state.photo?.status === 'in_progress') return false
      state.photo = { status: 'in_progress', startedAt: Date.now() }
    }) : undefined)
    if (staged && result.status === 'done' && allPhotosSaved(job, await this.media.confirmedTasks(row.id)))
      await this.completePhotoStep(load)
    return result
  }

  private completePhotoStep(load: () => Promise<InterviewRow>) {
    return this.update(load, (_row, state) => {
      if (state.photo?.status !== 'in_progress') return false
      state.photo = { ...state.photo, status: 'completed', endedAt: Date.now() }
    })
  }

  async candidateVoiceRecording(auth: string | undefined, body: unknown, file?: Upload) {
    const row = await this.byCandidate(auth)
    const step = current(row).phone
    if (jobOf(row).phoneTransport !== 'online' || !step?.onlineCall || !step.mediaConsentAt ||
      (step.status !== 'in_progress' && !finished(step))) throw new ConflictException('请先开始在线语音面试并同意录音')
    const input = record(body)
    const key = str(input.captureKey, '录音编号', 100)
    if (!/^[a-zA-Z0-9_-]+$/.test(key)) throw new BadRequestException('录音编号无效')
    return this.media.uploadVoice(row.id, key, typeof input.durationMs === 'string' ? Number(input.durationMs) : NaN, file)
  }

  async reportMedia(admin: Admin, id: string) {
    const row = await this.byAdmin(admin, id)
    const job = jobOf(row)
    return { items: await this.media.list(row.id), tasks: job.media?.tasks.map((task) => ({
      id: task.id, instruction: task.instruction, referenceId: task.referenceId,
      question: oralQuestions(job, 'video').find((question) => question.id === task.questionId)?.text,
      actionPoints: task.actionPoints, expressionPoints: task.expressionPoints,
    })) || [], phoneAnalysis: jobOf(row).media?.phoneAnalysis === true }
  }

  async reviewMedia(admin: Admin, id: string, mediaId: string, body: unknown) {
    const job = jobOf(await this.byAdmin(admin, id))
    await this.media.reviewScores(id, mediaId, job.media?.tasks ?? [], body, admin.username)
    return this.reportMedia(admin, id)
  }

  async reportMediaFile(admin: Admin, id: string, mediaId: string) {
    await this.byAdmin(admin, id)
    return this.media.content(id, mediaId)
  }

  async seed() {
    if (!demo || !this.accounts.some((account) => account.tenant === 'orange-demo')) return
    const id = 'demo-customer-success'
    const existing = await this.db.rows('SELECT id FROM jobs WHERE id = ?', id)
    if (existing.length) return
    const job: Job = {
      title: '客户成功专员',
      description: '橙子 AI 面试体验岗位。先完成一份简短问卷，再选择视频或电话面试。',
      stages: [
        { channels: ['questionnaire'], mode: 'all' },
        { channels: ['video', 'phone'], mode: 'any' },
      ],
      questionnaire: [
        {
          id: 'q1',
          type: 'single',
          text: '客户反馈系统异常，你的第一步是什么？',
          options: ['先确认影响范围和紧急程度', '直接关闭工单', '等客户再次来问'],
          answer: '先确认影响范围和紧急程度',
          rubric: '',
          points: 20,
        },
        {
          id: 'q2',
          type: 'text',
          text: '请简述你会如何向客户同步处理进度。',
          options: [],
          answer: '',
          rubric: '说明当前进展、下一步和预计更新时间，分别给分。',
          points: 30,
        },
      ],
      oral: [
        {
          id: 'o1',
          text: '请介绍一次你跟进客户问题的经历。',
          followUp: '可以追问你具体做了什么。',
          rubric: '描述背景、个人行动和结果，各项按证据给分。',
          points: 20,
        },
        {
          id: 'o2',
          text: '如果同一时间有多个客户请求，你会怎么排序？',
          followUp: '可以追问如何告知暂时无法处理的客户。',
          rubric: '综合紧急性、影响范围和沟通方案给分。',
          points: 15,
        },
        {
          id: 'o3',
          text: '如何确认一次客户问题已经处理完成？',
          followUp: '',
          rubric: '说明复验、客户确认和记录，按完整性给分。',
          points: 15,
        },
      ],
    }
    await this.db.transaction(async (db) => {
      await db.run(
        'INSERT INTO jobs (id, tenant, draft, active_version) VALUES (?, ?, ?, 1)',
        id,
        'orange-demo',
        JSON.stringify(job),
      )
      await db.run(
        'INSERT INTO job_versions (job_id, version, config) VALUES (?, 1, ?)',
        id,
        JSON.stringify(job),
      )
    })
  }

  async login(body: unknown, ip: string) {
    const input = record(body)
    const username = str(input.username, '用户名', 100)
    const password = str(input.password, '密码', 200)
    const now = Date.now()
    if (this.loginLimits.size > 5000) {
      for (const [key, attempt] of this.loginLimits) if (attempt.until <= now) this.loginLimits.delete(key)
    }
    const previous = this.loginLimits.get(ip)
    const attempt = previous && previous.until > now ? previous : { count: 0, until: now + 60_000 }
    if (attempt.count >= 10) throw new UnauthorizedException('尝试次数过多，请一分钟后再试')
    attempt.count++
    this.loginLimits.set(ip, attempt)
    const account = this.accounts.find((account) => account.username === username)
    if (!same(password, account?.password ?? 'unknown-credential') || !account)
      throw new UnauthorizedException('账号或密码错误')
    this.loginLimits.delete(ip)
    const session = secret()
    await this.db.run('DELETE FROM admin_sessions WHERE expires_at <= ?', now)
    await this.db.run(
      'INSERT INTO admin_sessions (token_hash, tenant, username, expires_at) VALUES (?, ?, ?, ?)',
      hash(session),
      account.tenant,
      account.username,
      now + 8 * hour,
    )
    return { token: session, username: account.username }
  }

  async admin(auth?: string) {
    const [session] = await this.db.rows<Admin>(
      'SELECT tenant, username FROM admin_sessions WHERE token_hash = ? AND expires_at > ?',
      token(auth),
      Date.now(),
    )
    if (!session) throw new UnauthorizedException('后台登录已过期')
    return session
  }

  async logout(auth?: string) {
    await this.db.run('DELETE FROM admin_sessions WHERE token_hash = ?', token(auth))
    return { ok: true }
  }

  async jobs(admin: Admin) {
    const rows = await this.db.rows<JobRow>(
      'SELECT id, tenant, draft, active_version FROM jobs WHERE tenant = ? ORDER BY id',
      admin.tenant,
    )
    return rows.map((row) => ({ id: row.id, version: row.active_version, ...parse<Job>(row.draft) }))
  }

  private async job(admin: Admin, id: string, query: Query = this.db) {
    const [row] = await query.rows<JobRow>('SELECT * FROM jobs WHERE id = ? AND tenant = ?', id, admin.tenant)
    if (!row) throw new NotFoundException('岗位不存在')
    return row
  }

  async saveJob(admin: Admin, body: unknown, id?: string) {
    const draft = validateJob(body)
    await this.confirmReferences(admin.tenant, draft)
    if (id) {
      await this.job(admin, id)
      await this.db.run(
        'UPDATE jobs SET draft = ? WHERE id = ? AND tenant = ?',
        JSON.stringify(draft),
        id,
        admin.tenant,
      )
    } else {
      id = randomUUID()
      await this.db.run(
        'INSERT INTO jobs (id, tenant, draft) VALUES (?, ?, ?)',
        id,
        admin.tenant,
        JSON.stringify(draft),
      )
    }
    return { id }
  }

  async publish(admin: Admin, id: string) {
    return this.db.transaction(async (db) => {
      const row = await this.job(admin, id, db)
      const config = validateJob(parse(row.draft), true)
      await this.confirmReferences(admin.tenant, config)
      const version = row.active_version + 1
      if (
        (await db.run(
          'UPDATE jobs SET active_version = ? WHERE id = ? AND active_version = ?',
          version,
          id,
          row.active_version,
        )) !== 1
      ) {
        throw new ConflictException('岗位刚被发布，请刷新重试')
      }
      await db.run(
        'INSERT INTO job_versions (job_id, version, config) VALUES (?, ?, ?)',
        id,
        version,
        JSON.stringify(config),
      )
      return { version }
    })
  }

  async invite(admin: Admin, jobId: string, body: unknown) {
    const input = record(body)
    const candidate = str(input.candidate, '候选人姓名', 100)
    const phone = str(input.phone, '手机号', 20, true)
    if (phone && !/^1[3-9]\d{9}$/.test(phone)) throw new BadRequestException('请输入中国大陆手机号')
    const row = await this.job(admin, jobId)
    if (!row.active_version) throw new ConflictException('请先发布岗位配置')
    const [version] = await this.db.rows<{ config: string }>(
      'SELECT config FROM job_versions WHERE job_id = ? AND version = ?',
      jobId,
      row.active_version,
    )
    const job = parse<Job>(version.config)
    if (job.phoneTransport !== 'online' && phoneLive() && !phone && job.stages.some((stage) => stage.channels.includes('phone'))) {
      throw new BadRequestException('该岗位开放真实外呼，请先填写候选人手机号')
    }
    const id = randomUUID()
    const code = secret()
    const now = Date.now()
    const inviteUntil = now + 7 * 24 * hour
    await this.db.run(
      'INSERT INTO interviews (id, tenant, job_id, job_version, candidate, candidate_phone, invite_hash, invite_until, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id,
      admin.tenant,
      jobId,
      row.active_version,
      candidate,
      phone || null,
      hash(code),
      inviteUntil,
      '{}',
      now,
    )
    const url = this.inviteUrl(code)
    return {
      id, url, expiresAt: inviteUntil,
      autoCopy: process.env.CANDIDATE_INVITE_AUTO_COPY === 'true' && url.startsWith('https://'),
    }
  }

  private inviteUrl(code: string) {
    const url = new URL(candidateUrl())
    url.hash = new URLSearchParams({ invite: code }).toString()
    return url.toString()
  }

  async renew(admin: Admin, id: string) {
    const code = secret()
    const inviteUntil = Date.now() + 7 * 24 * hour
    const changed = await this.db.run(
      'UPDATE interviews SET invite_hash = ?, invite_until = ?, candidate_hash = NULL, candidate_until = NULL WHERE id = ? AND tenant = ?',
      hash(code),
      inviteUntil,
      id,
      admin.tenant,
    )
    if (!changed) throw new NotFoundException('面试不存在')
    return { id, url: this.inviteUrl(code), expiresAt: inviteUntil }
  }

  async redeem(body: unknown) {
    const code = str(record(body).invite, '面试凭证', 60)
    if (!/^[\w-]{43}$/.test(code)) throw new UnauthorizedException('面试邀请无效')
    const now = Date.now()
    const session = secret()
    const changed = await this.db.run(
      'UPDATE interviews SET candidate_hash = ?, candidate_until = ? WHERE invite_hash = ? AND invite_until > ? AND candidate_hash IS NULL',
      hash(session),
      now + 24 * hour,
      hash(code),
      now,
    )
    if (!changed)
      throw new UnauthorizedException('邀请已使用或过期，请在原设备继续，或联系招聘人员获取新邀请')
    return { token: session }
  }

  private async byCandidate(auth?: string) {
    const [row] = await this.db.rows<InterviewRow>(
      selectInterview + ' WHERE i.candidate_hash = ? AND i.candidate_until > ?',
      token(auth),
      Date.now(),
    )
    if (!row) throw new UnauthorizedException('候选人会话已过期，请联系招聘人员')
    return row
  }

  private async byAdmin(admin: Admin, id: string) {
    const [row] = await this.db.rows<InterviewRow>(
      selectInterview + ' WHERE i.tenant = ? AND i.id = ?',
      admin.tenant,
      id,
    )
    if (!row) throw new NotFoundException('面试不存在')
    return row
  }

  async reports(admin: Admin) {
    const rows = await this.db.rows<InterviewRow>(
      selectInterview + ' WHERE i.tenant = ? ORDER BY i.created_at DESC LIMIT 200',
      admin.tenant,
    )
    return rows.map((row) => this.report(row))
  }

  async getReport(admin: Admin, id: string) {
    return this.report(await this.byAdmin(admin, id))
  }

  private report(row: InterviewRow) {
    const job = jobOf(row)
    const state = current(row)
    const steps = Object.fromEntries(
      channels.flatMap((channel) => {
        const step = state[channel]
        if (!step) return []
        const { rtcToken, rtcAgentId, rtcUserId, rtcChannel, phone, ...report } = step
        const scored = report.scores?.filter((score) => score.score !== null) ?? []
        return [
          [
            channel,
            {
              ...report,
              total: scored.length ? scored.reduce((sum, next) => sum + next.score!, 0) : null,
              max: report.scores?.reduce((sum, next) => sum + next.max, 0) ?? 0,
            },
          ],
        ]
      }),
    )
    return {
      id: row.id,
      candidate: row.candidate,
      title: job.title,
      version: row.job_version,
      createdAt: row.created_at,
      started: Object.keys(state).length > 0,
      finished: available(job, state).length === 0,
      steps,
    }
  }

  async snapshot(auth?: string) {
    const load = () => this.byCandidate(auth)
    const row = await load()
    const job = jobOf(row)
    const savedMediaTaskIds = job.media?.tasks.length ? await this.media.confirmedTasks(row.id) : []
    let state = current(row)
    if (state.photo?.status === 'in_progress' && allPhotosSaved(job, savedMediaTaskIds)) {
      await this.completePhotoStep(load)
      state = current(await load())
    }
    return {
      candidate: row.candidate,
      title: job.title,
      description: job.description,
      version: row.job_version,
      stages: job.stages,
      available: available(job, state),
      done: available(job, state).length === 0,
      states: Object.fromEntries(channels.map((channel) => [channel, state[channel]?.status ?? 'pending'])),
      questionnaire: job.questionnaire.map(({ id, text, type, options }) => ({ id, text, type, options })),
      mediaTasks: job.media?.tasks.map(({ id, kind, instruction, referenceId, pose, poseCheck, questionId, recordAudio }) => ({
        id, kind, instruction, pose, poseCheck, questionId, recordAudio, hasReference: Boolean(referenceId),
        question: questionId ? oralQuestions(job, 'video').find((item) => item.id === questionId)?.text : undefined,
      })) || [],
      savedMediaTaskIds,
      voiceRecordingSaved: job.phoneTransport === 'online' && state.phone?.status === 'in_progress' &&
        Boolean(state.phone.mediaConsentAt) && await this.media.hasVoiceRecording(row.id),
      phoneTransport: job.phoneTransport || 'carrier',
      phoneAnalysis: job.phoneTransport !== 'online' && job.media?.phoneAnalysis === true && (!phoneLive() || recordingPhone()),
      mediaRetentionDays: this.media.retentionDays,
      videoMode: videoLive() ? 'live' : demo ? 'demo' : 'unavailable',
      phoneMode: (job.phoneTransport === 'online' ? videoLive() : phoneLive()) ? 'live' : demo ? 'demo' : 'unavailable',
      phone: {
        scheduledAt: state.phone?.scheduledAt,
        masked: row.candidate_phone
          ? row.candidate_phone.slice(0, 3) + '****' + row.candidate_phone.slice(-4)
          : undefined,
      },
    }
  }

  private async write(row: InterviewRow, state: InterviewState) {
    const workPending = scoredChannels.some((channel) => {
      const step = state[channel]
      return step && working.has(step.status)
    }) ? 1 : 0
    return (
      (await this.db.run(
        'UPDATE interviews SET state = ?, revision = revision + 1, work_pending = ?, video_provider = ?, phone_ref = ? WHERE id = ? AND revision = ?',
        JSON.stringify(state),
        workPending,
        state.video?.providerId ?? null,
        state.phone?.onlineCall && state.phone.providerId ? onlinePhoneRef(state.phone.providerId) : state.phone?.reference ?? null,
        row.id,
        row.revision,
      )) === 1
    )
  }

  private async update(
    load: () => Promise<InterviewRow>,
    change: (row: InterviewRow, state: InterviewState) => boolean | void,
  ) {
    for (let attempt = 0; attempt < 5; attempt++) {
      const row = await load()
      const state = current(row)
      if (change(row, state) === false) return row
      if (await this.write(row, state)) return row
    }
    throw new ConflictException('面试状态刚刚发生变化，请重试')
  }

  async submitQuestionnaire(auth: string | undefined, body: unknown) {
    await this.update(
      () => this.byCandidate(auth),
      (row, state) => {
        if (finished(state.questionnaire)) return false
        const job = jobOf(row)
        ensureAvailable(job, state, 'questionnaire')
        const answers = questionnaireAnswers(job, record(body).answers)
        state.questionnaire = { status: 'submitted', answers, endedAt: Date.now() }
      },
    )
    return this.snapshot(auth)
  }

  async startCall(auth: string | undefined, body: unknown, channel: OralChannel) {
    const input = record(body)
    if (input.consent !== true) throw new BadRequestException('请确认已阅读面试及转写说明')
    if (!demo && !videoLive()) throw new ServiceUnavailableException('实时面试尚未开通')
    const load = () => this.byCandidate(auth)
    let reserved = false
    let reservationAt: number | undefined
    let previousSession: string | undefined
    const row = await this.update(load, (item, state) => {
      reserved = false
      reservationAt = undefined
      previousSession = undefined
      const job = jobOf(item)
      if (channel === 'phone' && job.phoneTransport !== 'online') throw new ConflictException('此岗位使用预约外呼')
      ensureAvailable(job, state, channel)
      const existing = state[channel]
      const mediaConsent = channel === 'phone' ? input.voiceConsent === true
        : input.mediaConsent === true && job.media?.tasks.some((task) => task.kind === 'video_clip')
      if (existing?.status === 'in_progress' && (!existing.providerId || input.reconnect !== true)) {
        if (mediaConsent && !existing.mediaConsentAt) {
          existing.mediaConsentAt = Date.now()
          return
        }
        return false
      }
      reserved = true
      reservationAt = Date.now()
      previousSession = existing?.providerId
      state[channel] = {
        status: 'in_progress', onlineCall: true, startedAt: reservationAt, turns: existing?.turns || [],
        mediaConsentAt: existing?.mediaConsentAt ?? (mediaConsent ? Date.now() : undefined),
      }
    })
    const job = jobOf(row)
    if (!videoLive()) return { mode: 'demo', questions: publicOralQuestions(oralQuestions(job, channel)) }
    if (reserved) {
      const startedAt = reservationAt
      try {
        if (previousSession) await stopVideo(previousSession).catch(() => {})
        const settings = await createVideo(job, randomUUID(), channel, current(row)[channel]?.turns)
        await this.update(load, (_item, state) => {
          const step = state[channel]
          if (step?.status !== 'in_progress' || step.startedAt !== startedAt)
            throw new ConflictException('实时会话已变化')
          Object.assign(step, settings)
        }).catch(async (error) => {
          await stopVideo(settings.providerId).catch(() => {})
          throw error
        })
      } catch {
        await this.update(load, (_item, state) => {
          const step = state[channel]
          if (step?.status !== 'in_progress' || step.startedAt !== startedAt) return false
          state[channel] = { ...step, status: 'failed', error: '实时面试连接失败，请重试' }
        })
        throw new ServiceUnavailableException('实时面试连接失败，请稍后重试')
      }
    }
    const step = current(await load())[channel]
    if (!step?.rtcToken) throw new ConflictException('实时会话正在创建，请稍后再试')
    return {
      mode: 'live',
      token: step.rtcToken,
      userId: step.rtcUserId,
      agentUserId: step.rtcAgentId,
      instanceId: step.providerId,
      channelId: step.rtcChannel,
    }
  }

  async finishCall(auth: string | undefined, body: unknown, channel: OralChannel) {
    const input = record(body)
    const recordingAnswer = channel === 'phone' && input.answerMode === 'recording'
    const load = () => this.byCandidate(auth)
    const voiceSaved = recordingAnswer && await this.media.hasVoiceRecording((await load()).id)
    let stopId: string | undefined
    await this.update(
      load,
      (row, state) => {
        stopId = undefined
        const job = jobOf(row)
        if (channel === 'phone' && job.phoneTransport !== 'online') throw new ConflictException('此岗位使用预约外呼')
        const step = state[channel]
        if (finished(step)) return false
        if (!step || step.status !== 'in_progress') throw new ConflictException('请先开始本场面试')
        if (step.providerId) {
          stopId = step.providerId
          state[channel] = {
            ...step,
            rtcToken: undefined,
            endedAt: Date.now(),
            status: 'awaiting_transcript',
            transcriptAfter: Date.now() + seconds(20),
          }
        } else {
          if (!demo || videoLive()) throw new ConflictException('实时会话尚未就绪')
          const questions = oralQuestions(job, channel)
          if (recordingAnswer) {
            if (!step.mediaConsentAt || !voiceSaved) throw new ConflictException('请先上传麦克风录音再提交')
            state.phone = {
              ...step,
              endedAt: Date.now(),
              status: 'review',
              scores: questions.map(({ id, text, points }) => ({
                questionId: id, title: text, max: points, score: null, evidence: '', reason: '请播放候选人录音后人工评分',
              })),
            }
            return
          }
          const answers = oralAnswers(questions, input.answers)
          state[channel] = {
            ...step,
            answers,
            endedAt: Date.now(),
            status: 'submitted',
            turns: this.demoTurns(questions, answers),
          }
        }
      },
    )
    if (stopId) await stopVideo(stopId).catch(() => console.warn('阿里云结束实时会话请求失败'))
    return this.snapshot(auth)
  }

  private demoTurns(questions: OralQuestion[], answers: Record<string, string>): Turn[] {
    return questions.flatMap((question, index) => [
      {
        id: question.id + '-ai',
        role: 'ai',
        text: question.text,
        questionId: question.id,
        position: index * 2,
      },
      {
        id: question.id + '-candidate',
        role: 'candidate',
        text: answers[question.id],
        questionId: question.id,
        position: index * 2 + 1,
      },
    ])
  }

  async schedulePhone(auth: string | undefined, body: unknown) {
    if (!demo && !phoneLive()) throw new ServiceUnavailableException('电话面试尚未开通')
    const input = record(body)
    const number = str(input.phone, '手机号', 20)
    if (!/^1[3-9]\d{9}$/.test(number)) throw new BadRequestException('请输入中国大陆手机号')
    if (input.consent !== true) throw new BadRequestException('请确认同意在预约时间接听 AI 面试电话')
    const now = Date.now()
    const at =
      input.immediate === true && demo && !phoneLive()
        ? now
        : Date.parse(str(input.scheduledAt, '预约时间', 40))
    if (!Number.isFinite(at) || at < now || at > now + 30 * 24 * hour)
      throw new BadRequestException('请选择未来 30 天内的时间')
    if (phoneLive()) {
      const chinaHour = (Math.floor(at / hour) + 8) % 24
      if (chinaHour < 9 || chinaHour >= 20 || at < now + seconds(60))
        throw new BadRequestException('请选择北京时间 09:00 至 20:00，至少提前一分钟预约')
    }
    await this.update(
      () => this.byCandidate(auth),
      (row, state) => {
        const job = jobOf(row)
        if (job.phoneTransport === 'online') throw new ConflictException('此岗位请直接开始在线语音面试')
        ensureAvailable(job, state, 'phone')
        if (phoneLive() && row.candidate_phone !== number)
          throw new BadRequestException('手机号与招聘方登记的不一致')
        if (state.phone?.status === 'calling') throw new ConflictException('当前呼叫正在进行')
        if ((state.phone?.attempts ?? 0) >= 3)
          throw new ConflictException('已达到本次邀请的最大呼叫次数，请联系招聘人员')
        state.phone = {
          status: 'scheduled',
          scheduledAt: at,
          phone: number,
          attempts: state.phone?.attempts ?? 0,
          mediaConsentAt: input.mediaConsent === true && job.media?.phoneAnalysis && (!phoneLive() || recordingPhone()) ? now : undefined,
        }
      },
    )
    return this.snapshot(auth)
  }

  async simulatePhone(auth: string | undefined, body: unknown) {
    if (!demo || phoneLive()) throw new NotFoundException('此环境不支持模拟电话')
    const input = record(body)
    const load = () => this.byCandidate(auth)
    if (input.action === 'questions') {
      const row = await load()
      if (jobOf(row).phoneTransport === 'online') throw new ConflictException('此岗位请直接开始在线语音面试')
      if (current(row).phone?.status !== 'calling') throw new ConflictException('请先完成预约并等待模拟来电')
      return { questions: publicOralQuestions(oralQuestions(jobOf(row), 'phone')) }
    }
    await this.update(load, (row, state) => {
      if (jobOf(row).phoneTransport === 'online') throw new ConflictException('此岗位请直接开始在线语音面试')
      if (finished(state.phone)) return false
      if (state.phone?.status !== 'calling') throw new ConflictException('请先完成预约并等待模拟来电')
      if (input.action === 'missed') {
        state.phone.status = 'missed'
        return
      }
      if (input.action !== 'answer') throw new BadRequestException('未知的模拟动作')
      const questions = oralQuestions(jobOf(row), 'phone')
      const answers = oralAnswers(questions, input.answers)
      state.phone = {
        ...state.phone,
        status: 'submitted',
        answers,
        turns: this.demoTurns(questions, answers),
        endedAt: Date.now(),
      }
    })
    if (input.action === 'answer') {
      const row = await load()
      const step = current(row).phone
      if (step?.mediaConsentAt && step.reference) await this.media.demoPhone(row.id, step.reference)
    }
    return this.snapshot(auth)
  }

  async review(admin: Admin, id: string, key: string, body: unknown) {
    const channel = findChannel(key)
    const input = record(body)
    const scores = record(input.scores)
    const note = str(input.note, '复核说明', 2000)
    await this.update(
      () => this.byAdmin(admin, id),
      (_row, state) => {
        const step = state[channel]
        if (!step?.scores || (step.status !== 'review' && step.status !== 'completed'))
          throw new ConflictException('请等待评分准备完成')
        step.scores = step.scores.map((score) => {
          const value = scores[score.questionId]
          if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > score.max)
            throw new BadRequestException('分数超出范围')
          return { ...score, score: value, reason: score.score === value ? score.reason : '人工复核评分' }
        })
        Object.assign(step, {
          status: 'completed',
          scoreSource: 'human',
          reviewNote: note,
          reviewedAt: Date.now(),
          reviewedBy: admin.username,
        })
      },
    )
    return this.getReport(admin, id)
  }

  private async getId(id: string) {
    const [row] = await this.db.rows<InterviewRow>(selectInterview + ' WHERE i.id = ?', id)
    if (!row) throw new NotFoundException('面试不存在')
    return row
  }

  async videoEvent(key: string, payload: unknown) {
    if (!process.env.IMS_CALLBACK_SECRET || !same(key, process.env.IMS_CALLBACK_SECRET))
      throw new UnauthorizedException()
    const body = record(payload)
    const raw = body.data ?? body.Data ?? body
    const event = record(typeof raw === 'string' ? JSON.parse(raw) : raw)
    const providerId = body.instanceId ?? event.instanceId
    if (typeof providerId !== 'string' || body.event !== 'chat_record') return { code: 0 }
    const rows = await this.db.rows<InterviewRow>(
      selectInterview + ' WHERE i.video_provider = ? OR i.phone_ref = ?', providerId, onlinePhoneRef(providerId),
    )
    const row = rows.find((item) => {
      const state = current(item)
      return state.video?.providerId === providerId || (state.phone?.onlineCall && state.phone.providerId === providerId)
    })
    if (!row) return { code: 0 }
    const channel = current(row).video?.providerId === providerId ? 'video' : 'phone'
    const turns = (Array.isArray(event.dialogues) ? event.dialogues : [event]).flatMap((item): Turn[] => {
      if (!item || typeof item !== 'object') return []
      const role = item.role ?? item.producer
      const text = item.text
      if (typeof text !== 'string' || !text.trim() || !['agent', 'assistant', 'user'].includes(String(role)))
        return []
      const timestamp = Number(item.time ?? item.start_timestamp)
      const order = Number.isFinite(timestamp) ? timestamp : Date.parse(String(body.timestamp)) || Date.now()
      const id = String(
        item.dialogueId ?? item.messageId ?? hash([role, item.sentence_id ?? order, text].join(':')),
      )
      return [{ id, role: role === 'user' ? 'candidate' : 'ai', text: text.slice(0, 4000), position: order }]
    })
    if (!turns.length) return { code: 0 }
    await this.update(
      () => this.getId(row.id),
      (_row, state) => {
        const step = state[channel]
        if (
          !step ||
          step.providerId !== providerId ||
          !['in_progress', 'awaiting_transcript'].includes(step.status)
        )
          return false
        step.turns ??= []
        for (const turn of turns) {
          if (step.turns.length >= 200) break
          if (!step.turns.some((existing) => existing.id === turn.id)) step.turns.push(turn)
        }
        step.turns.sort((left, right) => (left.position ?? 0) - (right.position ?? 0))
        if (step.status === 'awaiting_transcript') step.transcriptAfter = Date.now() + seconds(20)
      },
    )
    return { code: 0 }
  }

  async phoneEvent(key: string, payload: unknown) {
    if (!process.env.AICCS_CALLBACK_SECRET || !same(key, process.env.AICCS_CALLBACK_SECRET))
      throw new UnauthorizedException()
    for (const raw of Array.isArray(payload) ? payload : [payload]) {
      const event = record(raw)
      const reference = event.out_id
      const callId = event.call_id
      if (
        typeof reference !== 'string' ||
        typeof callId !== 'string' ||
        !Number.isFinite(Number(event.duration))
      )
        continue
      const [row] = await this.db.rows<InterviewRow>(selectInterview + ' WHERE i.phone_ref = ?', reference)
      if (!row) continue
      if (typeof event.record_file === 'string' && event.record_file) {
        const phone = current(row).phone
        if (jobOf(row).media?.phoneAnalysis && phone?.mediaConsentAt && phone.reference === reference &&
          (phone.providerId === callId || (!phone.providerId && phone.status === 'calling'))) {
          await this.media.receiveRecording(row.id, callId, event.record_file, Number(event.duration))
        }
        continue
      }
      await this.update(
        () => this.getId(row.id),
        (_row, state) => {
          const step = state.phone
          if (
            !step ||
            step.status !== 'calling' ||
            step.reference !== reference ||
            (step.providerId && step.providerId !== callId)
          )
            return false
          step.providerId = callId
          step.endedAt = Date.now()
          step.status = Number(event.duration) > 0 ? 'awaiting_transcript' : 'missed'
          step.transcriptAfter = Date.now()
        },
      )
    }
    return { code: 0, msg: '成功' }
  }

  async tick() {
    if (this.busy) return
    this.busy = true
    try {
      const rows = await this.db.rows<InterviewRow>(
        selectInterview + ' WHERE i.work_pending = 1 ORDER BY i.created_at',
      )
      for (const row of rows) {
        for (const channel of scoredChannels) {
          const step = current(row)[channel]
          if (!step) continue
          try {
            await this.work(row, channel, step)
          } catch {
            console.warn('面试后台任务将在下次轮询重试', row.id, channel)
          }
        }
      }
    } finally {
      this.busy = false
    }
  }

  private async work(row: InterviewRow, channel: ScoredChannel, step: Step) {
    const now = Date.now()
    const load = () => this.getId(row.id)
    if (channel === 'phone' && step.status === 'scheduled' && (step.scheduledAt ?? Infinity) <= now) {
      if (phoneLive() && now - step.scheduledAt! > seconds(300)) {
        await this.write(row, {
          ...current(row),
          phone: { ...step, status: 'failed', error: '已错过预约呼叫时段，请重新预约' },
        })
        return
      }
      const reference = randomBytes(7).toString('hex')
      if (
        !(await this.write(row, {
          ...current(row),
          phone: {
            ...step,
            status: 'calling',
            reference,
            startedAt: now,
            attempts: (step.attempts ?? 0) + 1,
          },
        }))
      )
        return
      if (!phoneLive() || !step.phone) return
      try {
        const providerId = await callPhone(jobOf(row), step.phone, reference, Boolean(step.mediaConsentAt && recordingPhone()))
        await this.update(load, (_latest, state) => {
          if (state.phone?.reference !== reference || state.phone.status !== 'calling') return false
          state.phone.providerId = providerId
        })
      } catch {
        await this.update(load, (_latest, state) => {
          if (state.phone?.reference !== reference || state.phone.status !== 'calling') return false
          state.phone.error = '外呼结果待确认，暂未自动重拨'
        })
      }
    } else if (
      channel === 'phone' &&
      step.status === 'calling' &&
      (step.startedAt ?? now) < now - 30 * 60_000
    ) {
      await this.write(row, {
        ...current(row),
        phone: { ...step, status: 'failed', error: '通话结果超时，请重新预约' },
      })
    } else if ((channel === 'video' || step.onlineCall) && step.status === 'in_progress' && (step.startedAt ?? now) < now - hour) {
      if (
        (await this.write(row, {
          ...current(row),
          [channel]: { ...step, rtcToken: undefined, status: 'failed', error: '实时面试会话已超时' },
        })) &&
        step.providerId
      ) {
        await stopVideo(step.providerId).catch(() => {})
      }
    } else if (step.status === 'awaiting_transcript' && (step.transcriptAfter ?? 0) <= now) {
      if (channel === 'video' || step.onlineCall) {
        await this.write(row, { ...current(row), [channel]: { ...step, status: 'submitted' } })
      } else if (channel === 'phone' && step.providerId) {
        const turns = await readPhoneTranscript(step.providerId, step.startedAt ?? now).catch(() => [])
        const checks = (step.transcriptChecks ?? 0) + 1
        const status = turns.length || checks >= 5 ? 'submitted' : 'awaiting_transcript'
        await this.write(row, {
          ...current(row),
          phone: {
            ...step,
            status,
            turns,
            transcriptChecks: checks,
            transcriptAfter: now + seconds(10 * checks),
          },
        })
      }
    } else if (step.status === 'submitted' && (step.gradeAfter ?? 0) <= now) {
      const job = jobOf(row)
      try {
        const result = await grade(job, channel, step)
        await this.write(row, {
          ...current(row),
          [channel]: {
            ...step,
            status: result.pending ? 'review' : 'completed',
            scores: result.scores,
            scoreSource: result.source,
          },
        })
      } catch {
        const failures = (step.gradingFailures ?? 0) + 1
        const questions = interviewQuestions(job, channel)
        const scores = questions.map((question) => ({
          questionId: question.id,
          title: question.text,
          max: question.points,
          evidence: step.answers?.[question.id] ?? '',
          score:
            'type' in question && question.type === 'single'
              ? step.answers?.[question.id] === question.answer
                ? question.points
                : 0
              : null,
          reason:
            'type' in question && question.type === 'single'
              ? '按标准答案计分'
              : '模型评分不可用，请人工复核',
        }))
        await this.write(row, {
          ...current(row),
          [channel]: {
            ...step,
            gradingFailures: failures,
            gradeAfter: now + seconds(10 * failures),
            ...(failures >= 3 ? { status: 'review', scores, scoreSource: 'rules' } : {}),
          },
        })
      }
    }
  }
}
