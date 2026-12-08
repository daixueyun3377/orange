import { BadRequestException, ConflictException } from '@nestjs/common'

export const scoredChannels = ['questionnaire', 'video', 'phone'] as const
export const channels = [...scoredChannels, 'photo'] as const
export type Channel = (typeof channels)[number]
export type ScoredChannel = (typeof scoredChannels)[number]
export type OralChannel = Exclude<ScoredChannel, 'questionnaire'>
export type Question = {
  id: string
  text: string
  type: 'single' | 'text'
  options: string[]
  answer: string
  rubric: string
  points: number
}
export type OralQuestion = { id: string; text: string; followUp: string; rubric: string; points: number }
export type PosePoint = { x: number; y: number }
export type PoseCheck = { side: 'left' | 'right'; holdMs: number }
export type MediaTask = {
  id: string
  kind: 'photo' | 'video_clip'
  instruction: string
  referenceId?: string
  actionRule?: string
  actionPoints?: number
  questionId?: string
  poseCheck?: PoseCheck
  expressionRule?: string
  expressionPoints?: number
  observe?: boolean
  recordAudio?: boolean
  pose?: { points: Record<string, PosePoint>; side: 'left' | 'right' | 'both'; mirrorAllowed: boolean }
}
export type MediaConfig = { tasks: MediaTask[]; phoneAnalysis: boolean }
export type Job = {
  title: string
  description: string
  stages: { channels: Channel[]; mode: 'all' | 'any' }[]
  questionnaire: Question[]
  oral: OralQuestion[]
  videoQuestions?: OralQuestion[]
  phoneQuestions?: OralQuestion[]
  phoneTransport?: 'carrier' | 'online'
  candidateFaq?: string
  media?: MediaConfig
}
export function oralQuestions(job: Job, channel: OralChannel) {
  return (channel === 'video' ? job.videoQuestions : job.phoneQuestions) ?? job.oral
}
export function interviewQuestions(job: Job, channel: ScoredChannel) {
  return channel === 'questionnaire' ? job.questionnaire : oralQuestions(job, channel)
}
export type Turn = {
  id: string
  role: 'candidate' | 'ai'
  text: string
  questionId?: string
  position?: number
}
export type Score = {
  questionId: string
  title: string
  score: number | null
  max: number
  evidence: string
  reason: string
}
export type Step = {
  status:
    | 'pending'
    | 'in_progress'
    | 'scheduled'
    | 'calling'
    | 'awaiting_transcript'
    | 'submitted'
    | 'review'
    | 'completed'
    | 'missed'
    | 'failed'
  answers?: Record<string, string>
  turns?: Turn[]
  scores?: Score[]
  scoreSource?: 'rules' | 'model' | 'demo' | 'human'
  scheduledAt?: number
  phone?: string
  providerId?: string
  rtcToken?: string
  rtcUserId?: string
  rtcAgentId?: string
  rtcChannel?: string
  reference?: string
  startedAt?: number
  endedAt?: number
  attempts?: number
  error?: string
  reviewNote?: string
  reviewedAt?: number
  reviewedBy?: string
  gradingFailures?: number
  gradeAfter?: number
  transcriptAfter?: number
  transcriptChecks?: number
  mediaConsentAt?: number
  onlineCall?: boolean
}
export type InterviewState = Partial<Record<Channel, Step>>

function fail(message: string): never {
  throw new BadRequestException(message)
}
export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('请求数据格式无效')
  return value as Record<string, unknown>
}
export function str(value: unknown, label: string, max = 500, optional = false): string {
  if (optional && (value === undefined || value === '')) return ''
  if (typeof value !== 'string' || (!optional && !value.trim()) || value.length > max)
    fail(label + '格式或长度不正确')
  return value.trim()
}
function list(value: unknown, label: string, max = 30) {
  if (!Array.isArray(value) || value.length > max) fail(label + '列表不正确')
  return value as unknown[]
}
function points(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 100)
    fail('分值必须为 1 到 100 的整数')
  return value
}
function id(value: unknown) {
  const result = str(value, '题目标识', 64)
  if (!/^[a-zA-Z0-9_-]+$/.test(result) || ['constructor', 'prototype', '__proto__'].includes(result))
    fail('题目标识格式不正确')
  return result
}
function validateMedia(value: unknown, publish: boolean, seen: Set<Channel>, job: Job): MediaConfig | undefined {
  if (value === undefined) return undefined
  const config = record(value)
  const tasks = list(config.tasks, '素材任务', 6).map((raw): MediaTask => {
    const task = record(raw)
    const kind = task.kind
    if (kind !== 'photo' && kind !== 'video_clip') fail('素材任务类型无效')
    const referenceId = str(task.referenceId, '参考图标识', 64, true) || undefined
    if (referenceId && !/^[a-f0-9-]{36}$/.test(referenceId)) fail('参考图标识无效')
    let pose: MediaTask['pose']
    if (task.pose !== undefined) {
      const input = record(task.pose)
      const side = input.side
      if (kind !== 'photo' || !referenceId || (side !== 'left' && side !== 'right' && side !== 'both')) {
        fail('自动拍照需要参考图和有效的比对部位')
      }
      const entries = Object.entries(record(input.points))
      const needed = side === 'both' ? [11, 12, 13, 14, 15, 16] : side === 'left' ? [11, 12, 13, 15] : [11, 12, 14, 16]
      if (entries.length > 6 || needed.some((index) => !entries.some(([name]) => name === String(index)))) {
        fail('参考图缺少所选姿势的肩、肘或手腕')
      }
      const coordinates = Object.fromEntries(entries.map(([index, rawPoint]) => {
        const { x, y } = record(rawPoint)
        if (!['11', '12', '13', '14', '15', '16'].includes(index) ||
          typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y) ||
          x < 0 || x > 1 || y < 0 || y > 1) fail('参考姿势坐标无效')
        return [index, { x, y }]
      }))
      if (Math.hypot(coordinates[11].x - coordinates[12].x, coordinates[11].y - coordinates[12].y) < 0.035) {
        fail('参考图中双肩过近，请换一张正面且清晰的图')
      }
      pose = { points: coordinates, side, mirrorAllowed: input.mirrorAllowed === true }
    }
    const video = kind === 'video_clip'
    const questionId = video && task.questionId ? id(task.questionId) : undefined
    if (publish && questionId && !oralQuestions(job, 'video').some((question) => question.id === questionId))
      fail('短片关联的视频题目不存在，请重新选择')
    let poseCheck: PoseCheck | undefined
    if (video && task.poseCheck !== undefined) {
      const { side, holdMs } = record(task.poseCheck)
      if ((side !== 'left' && side !== 'right') || typeof holdMs !== 'number' ||
        !Number.isInteger(holdMs) || holdMs < 500 || holdMs > 5000) fail('举手保持时间须在 0.5 至 5 秒之间')
      poseCheck = { side, holdMs }
    }
    const actionRule = video && !poseCheck ? str(task.actionRule, '动作评分规则', 1500, true) : ''
    if (publish && video && !poseCheck && task.actionRule !== undefined && !actionRule)
      fail('请填写模型实操评分规则')
    const actionPoints = (actionRule || poseCheck) && task.actionPoints !== undefined ? points(task.actionPoints) : undefined
    if (publish && (actionRule || poseCheck) && actionPoints === undefined) fail('请填写动作评分满分')
    const expressionRule = video ? str(task.expressionRule, '可观察表现规则', 1500, true) : ''
    const expressionPoints = expressionRule && task.expressionPoints !== undefined ? points(task.expressionPoints) : undefined
    if (publish && expressionRule && expressionPoints === undefined) fail('请填写可观察表现满分')
    return {
      id: id(task.id), kind, referenceId, pose,
      actionRule: video && !poseCheck && task.actionRule !== undefined ? actionRule : undefined, actionPoints,
      questionId, poseCheck, expressionRule: expressionRule || undefined, expressionPoints,
      observe: video && typeof task.observe === 'boolean' ? task.observe : undefined,
      recordAudio: video && task.recordAudio === true ? true : undefined,
      instruction: str(task.instruction, '拍摄动作说明', 500, !publish),
    }
  })
  if (new Set(tasks.map((task) => task.id)).size !== tasks.length) fail('素材任务标识重复')
  const phoneAnalysis = config.phoneAnalysis === true
  if (publish && ((tasks.some((task) => task.kind === 'video_clip') && !seen.has('video')) || (phoneAnalysis && !seen.has('phone')))) {
    fail('请先在面试流程中启用相应的视频或电话渠道')
  }
  return { tasks, phoneAnalysis }
}
function validateOralQuestions(value: unknown, label: string, publish: boolean): OralQuestion[] {
  const questions = list(value, label).map((raw) => {
    const question = record(raw)
    return {
      id: id(question.id),
      text: str(question.text, '题目', 500, !publish),
      followUp: str(question.followUp, '追问范围', 1000, true),
      rubric: str(question.rubric, '评分规则', 2000, !publish),
      points: points(question.points),
    }
  })
  if (new Set(questions.map((question) => question.id)).size !== questions.length) fail(label + '标识重复')
  return questions
}
export function validateJob(value: unknown, publish = false): Job {
  const input = record(value)
  const seen = new Set<Channel>()
  const stages = list(input.stages, '环节', channels.length).map((raw) => {
    const stage = record(raw)
    const selected = list(stage.channels, '渠道', channels.length).map((item) => {
      if (!channels.includes(item as Channel)) fail('渠道无效')
      const channel = item as Channel
      if (seen.has(channel)) fail('每种面试渠道只可配置一次')
      seen.add(channel)
      return channel
    })
    const mode = stage.mode
    if ((publish && !selected.length) || (mode !== 'all' && mode !== 'any')) fail('请为每个环节选择面试方式')
    return { channels: selected, mode } as Job['stages'][number]
  })
  const publishQuestionnaire = publish && seen.has('questionnaire')
  const questionnaire = list(input.questionnaire, '问卷题目').map((raw) => {
    const question = record(raw)
    const type = question.type
    if (type !== 'single' && type !== 'text') fail('问卷题型无效')
    const options =
      type === 'single'
        ? list(question.options, '选项', 8).map((option) => str(option, '选项', 300, !publishQuestionnaire))
        : []
    const answer = type === 'single' ? str(question.answer, '标准答案', 300, !publishQuestionnaire) : ''
    if (
      type === 'single' &&
      publishQuestionnaire &&
      (options.length < 2 || new Set(options).size !== options.length || !options.includes(answer))
    )
      fail('单选题至少需要两个不同选项及有效的标准答案')
    return {
      id: id(question.id),
      text: str(question.text, '题目', 500, !publishQuestionnaire),
      type,
      options,
      answer,
      rubric: type === 'text' ? str(question.rubric, '评分规则', 2000, !publishQuestionnaire) : '',
      points: points(question.points),
    } as Question
  })
  const validateShared = publish && (['video', 'phone'] as const).some((channel) =>
    seen.has(channel) && input[channel === 'video' ? 'videoQuestions' : 'phoneQuestions'] === undefined)
  const oral = validateOralQuestions(input.oral, '通用口头题', validateShared)
  const videoQuestions = input.videoQuestions === undefined ? undefined
    : validateOralQuestions(input.videoQuestions, '视频题目', publish && seen.has('video'))
  const phoneQuestions = input.phoneQuestions === undefined ? undefined
    : validateOralQuestions(input.phoneQuestions, '电话题目', publish && seen.has('phone'))
  const ids = [...questionnaire, ...oral].map((question) => question.id)
  if (new Set(ids).size !== ids.length) fail('题目标识重复')
  if (input.phoneTransport !== undefined && input.phoneTransport !== 'online' && input.phoneTransport !== 'carrier')
    fail('语音面试接入方式无效')
  const job: Job = {
    title: str(input.title, '岗位名称', 100),
    description: str(input.description, '岗位说明', 2000, true),
    stages,
    questionnaire,
    oral,
    videoQuestions,
    phoneQuestions,
    phoneTransport: input.phoneTransport,
    candidateFaq: str(input.candidateFaq, '候选人答疑资料', 4000, true) || undefined,
  }
  job.media = validateMedia(input.media, publish, seen, job)
  if (publish) {
    if (!stages.length) fail('请配置至少一个面试环节')
    const labels = { questionnaire: '问卷', video: '视频面试', phone: '电话面试' }
    for (const channel of scoredChannels) {
      if (seen.has(channel) && !interviewQuestions(job, channel).length) fail('请为' + labels[channel] + '添加题目')
    }
    if (seen.has('photo') && !job.media?.tasks.some((task) => task.kind === 'photo')) fail('请为拍照环节添加至少一个拍照任务')
  }
  return job
}
export const finished = (step?: Step) =>
  Boolean(step && ['submitted', 'awaiting_transcript', 'review', 'completed'].includes(step.status))
const selected = (step?: Step) => Boolean(step && step.status !== 'pending')
export function available(job: Job, state: InterviewState) {
  for (const stage of job.stages) {
    const done =
      stage.mode === 'all'
        ? stage.channels.every((channel) => finished(state[channel]))
        : stage.channels.some((channel) => finished(state[channel]))
    if (done) continue
    if (stage.mode === 'any') {
      const choice = stage.channels.find((channel) => selected(state[channel]))
      return choice ? [choice] : stage.channels
    }
    return stage.channels.filter((channel) => !finished(state[channel]))
  }
  return []
}
export function ensureAvailable(job: Job, state: InterviewState, channel: Channel) {
  if (!available(job, state).includes(channel)) throw new ConflictException('当前环节不可开始或已经完成')
}
export function questionnaireAnswers(job: Job, value: unknown) {
  const raw = record(value)
  return Object.fromEntries(
    job.questionnaire.map((question) => {
      const answer = str(raw[question.id], '请回答「' + question.text + '」', 4000)
      if (question.type === 'single' && !question.options.includes(answer)) fail('请从给出的选项中作答')
      return [question.id, answer]
    }),
  )
}
export function oralAnswers(questions: OralQuestion[], value: unknown) {
  const raw = record(value)
  return Object.fromEntries(
    questions.map((question) => [question.id, str(raw[question.id], '请回答「' + question.text + '」', 4000)]),
  )
}
