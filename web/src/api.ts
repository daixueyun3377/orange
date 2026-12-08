export type Channel = 'questionnaire' | 'video' | 'phone' | 'photo'
export const channelNames: Record<Channel, string> = {
  questionnaire: '问卷',
  video: '视频面试',
  phone: '电话面试',
  photo: '拍照任务',
}
export const statuses: Record<string, string> = {
  pending: '待开始',
  in_progress: '面试中',
  scheduled: '已预约',
  calling: '通话中',
  awaiting_transcript: '等待转写',
  submitted: '评分中',
  review: '待人工评分',
  completed: '已出分',
  missed: '未接听',
  failed: '需重试',
}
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
export type PosePoint = {x: number; y: number}
export type MediaTask = {
  id: string; kind: 'photo' | 'video_clip'; instruction: string; referenceId?: string; actionRule?: string; actionPoints?: number
  questionId?: string; poseCheck?: {side: 'left' | 'right'; holdMs: number}; expressionRule?: string; expressionPoints?: number
  observe?: boolean; recordAudio?: boolean
  pose?: {points: Record<string, PosePoint>; side: 'left' | 'right' | 'both'; mirrorAllowed: boolean}
}
export type MediaConfig = {tasks: MediaTask[]; phoneAnalysis: boolean}
export type Job = {
  id?: string
  version?: number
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
export type Score = {
  questionId: string
  title: string
  score: number | null
  max: number
  evidence: string
  reason: string
}
export type ReportStep = {
  onlineCall?: boolean
  status: string
  total: number | null
  max: number
  scores?: Score[]
  answers?: Record<string, string>
  turns?: { id: string; role: string; text: string }[]
  scoreSource?: string
  reviewNote?: string
  scheduledAt?: number
  reviewedAt?: number
  reviewedBy?: string
  error?: string
}
export type Report = {
  id: string
  title: string
  candidate: string
  version: number
  createdAt: number
  started: boolean
  finished: boolean
  steps: Partial<Record<Channel, ReportStep>>
}
export function dateLabel(value: number) {
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(value)
}
export async function api<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const token = sessionStorage.getItem('orange-admin')
  const response = await fetch('/api/' + path, {
    method,
    headers: {
      ...(body === undefined || body instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
    },
    body: body === undefined || body instanceof FormData ? body : JSON.stringify(body),
  })
  if (response.status === 401 && path !== 'admin/login') {
    sessionStorage.removeItem('orange-admin')
    window.dispatchEvent(new Event('orange-session-expired'))
  }
  const data = await response.json()
  if (!response.ok) throw new Error(data.message || '请求失败，请重试')
  return data as T
}

export async function mediaBlob(path: string) {
  const token = sessionStorage.getItem('orange-admin')
  const response = await fetch('/api/admin/' + path, { headers: { Authorization: 'Bearer ' + token } })
  if (!response.ok) throw new Error('素材无法打开，请确认权限和保留期限')
  return response.blob()
}
