import { BadRequestException, ConflictException, NotFoundException, ServiceUnavailableException } from '@nestjs/common'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import OSS from 'ali-oss'
import { record, str, type MediaTask } from './domain.js'
import { analyzeMedia, probeVoiceRecording, type MediaAnalysis } from './mediaAnalysis.js'
import { hash } from './security.js'
import { Store } from './store.js'

export const mediaLimit = 12 * 1024 * 1024
export const photoLimit = 2 * 1024 * 1024
export const voiceRecordingLimit = 24 * 1024 * 1024
export type Upload = { buffer: Buffer }
type Kind = MediaTask['kind'] | 'phone_audio' | 'online_audio'
type Status = 'receiving' | 'record_pending' | 'queued' | 'processing' | 'done' | 'review' | 'expired'
type MediaRow = {
  id: string
  interview_id: string
  kind: Kind
  capture_key: string
  task_key: string | null
  mode: string | null
  object_key: string
  mime: string | null
  source_url: string | null
  duration_ms: number | null
  status: Status
  analysis: string | null
  attempts: number
  created_at: number
  next_at: number
  expires_at: number
}

function fileType(buffer: Buffer) {
  if (buffer.length < 12) return ''
  if (buffer.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'image/jpeg'
  if (buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png'
  if (buffer.toString('ascii', 4, 8) === 'ftyp') return 'video/mp4'
  if (buffer.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) return 'video/webm'
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WAVE') return 'audio/wav'
  if (buffer.toString('ascii', 0, 3) === 'ID3' || (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0))
    return 'audio/mpeg'
  return ''
}

class Objects {
  private readonly root = resolve(process.env.MEDIA_DIR || 'data/media')
  private readonly client = process.env.OSS_BUCKET
    ? new OSS({
        bucket: process.env.OSS_BUCKET,
        region: process.env.OSS_REGION || 'oss-cn-hangzhou',
        accessKeyId: process.env.ALIBABA_CLOUD_ACCESS_KEY_ID || '',
        accessKeySecret: process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET || '',
        stsToken: process.env.ALIBABA_CLOUD_SECURITY_TOKEN,
        secure: true,
        timeout: 25_000,
      })
    : undefined

  async put(key: string, content: Buffer, mime: string) {
    if (this.client) {
      await this.client.put(key, content, { mime })
      return
    }
    const target = resolve(this.root, key)
    const temporary = target + '.' + randomUUID() + '.tmp'
    await mkdir(dirname(target), { recursive: true })
    try {
      await writeFile(temporary, content, { mode: 0o600 })
      await rename(temporary, target)
    } finally {
      await rm(temporary, { force: true })
    }
  }

  async exists(key: string) {
    try {
      if (this.client) await this.client.head(key)
      else await stat(resolve(this.root, key))
      return true
    } catch {
      return false
    }
  }

  async get(key: string): Promise<Buffer> {
    try {
      if (this.client) return (await this.client.get(key)).content as Buffer
      return await readFile(resolve(this.root, key))
    } catch (error) {
      const reason = error as { code?: string; status?: number }
      if (reason.code === 'ENOENT' || reason.status === 404) throw new NotFoundException('媒体文件不存在')
      throw error
    }
  }

  async remove(key: string) {
    if (this.client) await this.client.delete(key)
    else await rm(resolve(this.root, key), { force: true })
  }
}

function referenceKey(tenant: string, id: string) {
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new NotFoundException('参考图不存在')
  return 'references/' + hash(tenant) + '/' + id + '.jpg'
}

function poseAnalysis(task: MediaTask, evidence: unknown, duration = 0): MediaAnalysis | undefined {
  if (!task.poseCheck || !task.actionPoints) return
  const fallback = { findings: [], note: '没有足够的端侧姿势数据，请查看短片人工复核。' }
  if (typeof evidence !== 'string') return fallback
  let parsed: unknown
  try { parsed = JSON.parse(evidence) } catch { throw new BadRequestException('姿势数据格式无效') }
  const { atMs, heldMs, visibleMs } = record(parsed)
  if (typeof atMs !== 'number' || typeof heldMs !== 'number' || typeof visibleMs !== 'number' ||
    ![atMs, heldMs, visibleMs].every((value) => Number.isInteger(value) && value >= 0 && value <= duration) ||
    heldMs > visibleMs || atMs + heldMs > duration) throw new BadRequestException('姿势数据超出短片时长')
  const passed = heldMs >= task.poseCheck.holdMs
  if (!passed && visibleMs < duration * 0.8) return fallback
  const observation = '端侧观察：' + (task.poseCheck.side === 'left' ? '左手' : '右手') +
    '高于肩膀的最长连续时长为 ' + (heldMs / 1000).toFixed(1) + ' 秒。'
  return {
    findings: [{ atMs, category: 'pose', observation }],
    note: '端侧数据生成的建议分，请结合短片复核。',
    actionScore: { max: task.actionPoints, score: passed ? task.actionPoints : 0, atMs, source: 'device' },
  }
}

const canFetch = (source: string) => {
  try {
    const url = new URL(source)
    const hosts = (process.env.AICCS_RECORDING_HOSTS || '').split(',').map((host) => host.trim().toLowerCase())
    return url.protocol === 'https:' && !url.port && !url.username && !url.password && hosts.includes(url.hostname)
  } catch {
    return false
  }
}

export class Media {
  private readonly objects = new Objects()
  get retentionDays() {
    const days = Number(process.env.MEDIA_RETENTION_DAYS || 7)
    return Number.isInteger(days) && days > 0 && days <= 365 ? days : 7
  }
  private running = false
  constructor(private readonly db: Store) {}

  async uploadReference(tenant: string, file?: Upload) {
    if (!file || file.buffer.length > photoLimit || fileType(file.buffer) !== 'image/jpeg') {
      throw new BadRequestException('请上传 2 MB 以内的 JPEG 参考图')
    }
    const id = randomUUID()
    await this.objects.put(referenceKey(tenant, id), file.buffer, 'image/jpeg')
    return { referenceId: id }
  }

  verifyReference(tenant: string, id: string) {
    return this.objects.exists(referenceKey(tenant, id))
  }

  async reference(tenant: string, id: string) {
    return { mime: 'image/jpeg', bytes: await this.objects.get(referenceKey(tenant, id)) }
  }

  private async find(interview: string, kind: Kind, key: string) {
    const [row] = await this.db.rows<MediaRow>(
      'SELECT * FROM interview_media WHERE interview_id = ? AND kind = ? AND capture_key = ?', interview, kind, key,
    )
    return row
  }

  private async insert(interview: string, kind: Kind, key: string, values: {
    task?: string; mode?: string; mime?: string; source?: string; duration?: number; status: Status
  }) {
    const id = randomUUID()
    const now = Date.now()
    const expires = now + this.retentionDays * 86_400_000
    try {
      await this.db.run(
        'INSERT INTO interview_media (id, interview_id, kind, capture_key, task_key, mode, object_key, mime, source_url, duration_ms, status, next_at, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        id, interview, kind, key, values.task ?? null, values.mode ?? null, 'interviews/' + interview + '/' + id,
        values.mime ?? null, values.source ?? null, values.duration ?? null, values.status, now, now, expires,
      )
    } catch (error) {
      const existing = await this.find(interview, kind, key)
      if (existing) return { row: existing, created: false }
      throw error
    }
    return { row: (await this.find(interview, kind, key))!, created: true }
  }

  async upload(interview: string, task: MediaTask, info: { key: string; mode: string; duration?: number; poseEvidence?: unknown },
    file?: Upload, beforeSave?: () => Promise<unknown>) {
    if (!file?.buffer.length || file.buffer.length > mediaLimit) throw new BadRequestException('素材为空或文件过大')
    const mime = fileType(file.buffer)
    if (task.kind === 'photo' && (!['image/jpeg', 'image/png'].includes(mime) || file.buffer.length > photoLimit))
      throw new BadRequestException('照片仅支持 2 MB 以内的 JPEG 或 PNG')
    if (task.kind === 'video_clip' && (!['video/mp4', 'video/webm'].includes(mime) ||
      !Number.isInteger(info.duration) || info.duration! < 1000 || info.duration! > 15_000)) {
      throw new BadRequestException('请上传 1 到 15 秒的 MP4 或 WebM 短片')
    }
    const local = poseAnalysis(task, info.poseEvidence, info.duration)
    if (beforeSave) await beforeSave()
    const needsModel = Boolean(task.actionRule || task.expressionRule || (!task.poseCheck && task.observe !== false))
    const status = task.kind === 'photo' || !needsModel && !local ? 'done'
      : local && !task.expressionRule ? (local.actionScore ? 'done' : 'review') : 'queued'
    return this.saveCapture(interview, task.kind, info.key, {
      task: task.id, mode: info.mode, mime, duration: info.duration, bytes: file.buffer, status, analysis: local,
    })
  }

  async uploadVoice(interview: string, key: string, elapsed: number, file?: Upload) {
    if (!file?.buffer.length || file.buffer.length > voiceRecordingLimit || !Number.isInteger(elapsed) ||
      elapsed < 1 || elapsed > 3_600_000) throw new BadRequestException('录音为空、过大或超过 60 分钟')
    const container = fileType(file.buffer)
    const mime = container === 'video/mp4' ? 'audio/mp4' : container === 'video/webm' ? 'audio/webm' : undefined
    if (!mime) throw new BadRequestException('录音仅支持 MP4 或 WebM 音频')
    const existing = await this.find(interview, 'online_audio', key)
    if (existing && existing.status !== 'receiving') return { mediaId: existing.id, status: existing.status }
    let duration: number | null | undefined
    try {
      duration = await probeVoiceRecording(file.buffer, mime)
    } catch (error) {
      if ((error as { code?: string }).code === 'ENOENT') throw new ServiceUnavailableException('录音校验服务暂不可用')
      throw new BadRequestException('录音文件无法读取，请重新录制')
    }
    if (duration === null || (duration ?? elapsed) > 3_600_000)
      throw new BadRequestException('录音必须是可播放的单轨音频，且不超过 60 分钟')
    return this.saveCapture(interview, 'online_audio', key, { mime, duration: duration ?? elapsed, bytes: file.buffer, status: 'done' })
  }

  private async saveCapture(interview: string, kind: Kind, key: string, values: {
    task?: string; mode?: string; mime: string; duration?: number; bytes: Buffer; status: Status; analysis?: MediaAnalysis
  }) {
    const { row, created } = await this.insert(interview, kind, key, {
      task: values.task, mode: values.mode, mime: values.mime, duration: values.duration, status: 'receiving',
    })
    if (row.task_key !== (values.task ?? null)) throw new ConflictException('上传编号已经用于其他任务')
    if (!created && row.status !== 'receiving') return { mediaId: row.id, status: row.status }
    if (!created && row.next_at > Date.now()) throw new ConflictException('素材正在上传，请稍候再试')
    const lock = Date.now() + 60_000
    const claimed = await this.db.run(
      "UPDATE interview_media SET next_at = ? WHERE id = ? AND status = 'receiving' AND next_at = ?",
      lock, row.id, row.next_at,
    )
    if (!claimed) throw new ConflictException('素材正在上传，请稍候再试')
    try {
      await this.objects.put(row.object_key, values.bytes, values.mime)
      await this.db.run('UPDATE interview_media SET mime = ?, status = ?, analysis = ?, next_at = ? WHERE id = ? AND next_at = ?',
        values.mime, values.status, values.analysis ? JSON.stringify(values.analysis) : null, Date.now(), row.id, lock)
    } catch (error) {
      await this.db.run("UPDATE interview_media SET next_at = ? WHERE id = ? AND status = 'receiving' AND next_at = ?", Date.now(), row.id, lock)
      throw error
    }
    return { mediaId: row.id, status: values.status }
  }

  async receiveRecording(interview: string, callId: string, source: string, duration: number) {
    if (callId.length > 100 || source.length > 2000 || !Number.isFinite(duration) || duration <= 0) return
    const acceptable = canFetch(source)
    const { row, created } = await this.insert(interview, 'phone_audio', callId, {
      source: acceptable ? source : undefined, duration: Math.min(duration * 1000, 3_600_000),
      status: acceptable ? 'record_pending' : 'review',
    })
    if (created && !acceptable) await this.review(row, '录音来源未配置或未通过校验，请核对电话服务配置')
  }

  async demoPhone(interview: string, captureKey: string) {
    const { row, created } = await this.insert(interview, 'phone_audio', captureKey, { mode: 'demo', status: 'review' })
    if (created) await this.review(row, '模拟电话没有真实录音。接入获准外呼的线路后可分析通话语音。')
  }

  async list(interview: string) {
    const rows = await this.db.rows<MediaRow>(
      "SELECT * FROM interview_media WHERE interview_id = ? AND status <> 'receiving' ORDER BY created_at, id", interview,
    )
    return rows.map((row) => ({
      id: row.id, kind: row.kind, status: row.status, mode: row.mode, taskKey: row.task_key,
      expiresAt: row.expires_at, playable: Boolean(row.mime && row.expires_at > Date.now()),
      analysis: row.analysis ? JSON.parse(row.analysis) as MediaAnalysis : undefined,
    }))
  }

  async confirmedTasks(interview: string) {
    const rows = await this.db.rows<{ task_key: string }>(
      "SELECT DISTINCT task_key FROM interview_media WHERE interview_id = ? AND task_key IS NOT NULL AND status NOT IN ('receiving', 'expired') AND expires_at > ?",
      interview, Date.now(),
    )
    return rows.map((row) => row.task_key)
  }

  async hasVoiceRecording(interview: string) {
    const rows = await this.db.rows<{ id: string }>(
      "SELECT id FROM interview_media WHERE interview_id = ? AND kind = 'online_audio' AND status = 'done' AND expires_at > ? LIMIT 1",
      interview, Date.now(),
    )
    return rows.length > 0
  }

  async reviewScores(interview: string, mediaId: string, tasks: MediaTask[], body: unknown, reviewer: string) {
    const input = record(body)
    const note = str(input.note, '复核说明', 2000)
    await this.db.transaction(async (db) => {
      const [row] = await db.rows<MediaRow>('SELECT * FROM interview_media WHERE id = ? AND interview_id = ?', mediaId, interview)
      if (!row || row.kind !== 'video_clip') throw new NotFoundException('短片不存在')
      if (!['done', 'review'].includes(row.status) || row.expires_at <= Date.now())
        throw new ConflictException('请等待短片分析完成，或检查素材是否已过期')
      const task = tasks.find((item) => item.id === row.task_key)
      if (!task?.actionPoints && !task?.expressionPoints) throw new BadRequestException('此任务未配置画面评分')
      const score = (value: unknown, max?: number) => {
        if (max === undefined && value === undefined) return undefined
        if (typeof value !== 'number' || max === undefined || !Number.isFinite(value) || value < 0 || value > max)
          throw new BadRequestException('分数超出岗位规则规定的范围')
        return value
      }
      const previous: MediaAnalysis = row.analysis ? JSON.parse(row.analysis) : { findings: [] }
      const analysis: MediaAnalysis = {
        ...previous,
        review: { action: score(input.action, task.actionPoints), expression: score(input.expression, task.expressionPoints), note, reviewer, at: Date.now() },
      }
      const updated = await db.run("UPDATE interview_media SET analysis = ?, status = 'done' WHERE id = ? AND status IN ('done', 'review') AND expires_at > ?",
        JSON.stringify(analysis), row.id, Date.now())
      if (!updated) throw new ConflictException('短片状态已经变化，请刷新')
    })
  }

  async content(interview: string, mediaId: string) {
    const [row] = await this.db.rows<MediaRow>(
      "SELECT * FROM interview_media WHERE id = ? AND interview_id = ? AND status <> 'receiving' AND expires_at > ?",
      mediaId, interview, Date.now(),
    )
    if (!row?.mime) throw new NotFoundException('素材文件已清理或尚未就绪')
    return { mime: row.mime, bytes: await this.objects.get(row.object_key) }
  }

  private async review(row: MediaRow, note: string) {
    const previous = row.analysis ? JSON.parse(row.analysis) : { findings: [] }
    await this.db.run("UPDATE interview_media SET status = 'review', analysis = ?, source_url = NULL WHERE id = ?", JSON.stringify({ ...previous, note }), row.id)
  }

  private async fetchRecording(source: string) {
    if (!canFetch(source)) throw new Error('录音来源未通过校验')
    const response = await fetch(source, { redirect: 'error', signal: AbortSignal.timeout(25_000) })
    if (!response.ok || !response.body || Number(response.headers.get('content-length')) > mediaLimit * 2) {
      await response.body?.cancel()
      throw new Error('录音下载失败或超过大小限制')
    }
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let size = 0
    try {
      while (true) {
        const item = await reader.read()
        if (item.done) break
        size += item.value.length
        if (size > mediaLimit * 2) throw new Error('录音超过大小限制')
        chunks.push(item.value)
      }
    } finally {
      await reader.cancel().catch(() => {})
    }
    const bytes = Buffer.concat(chunks)
    const mime = fileType(bytes)
    if (!mime.startsWith('audio/')) throw new Error('无法识别录音格式')
    return { bytes, mime }
  }

  async tick() {
    if (this.running) return
    this.running = true
    try {
      const now = Date.now()
      const expired = await this.db.rows<MediaRow>(
        "SELECT * FROM interview_media WHERE expires_at <= ? AND next_at <= ? AND status <> 'expired' LIMIT 20", now, now,
      )
      for (const row of expired) {
        try {
          await this.objects.remove(row.object_key)
          await this.db.run("UPDATE interview_media SET status = 'expired', source_url = NULL, mime = NULL, analysis = NULL WHERE id = ?", row.id)
        } catch {
          await this.db.run('UPDATE interview_media SET next_at = ? WHERE id = ?', now + 300_000, row.id)
        }
      }
      const rows = await this.db.rows<MediaRow>(
        "SELECT * FROM interview_media WHERE status IN ('queued', 'record_pending', 'processing') AND next_at <= ? AND expires_at > ? ORDER BY created_at LIMIT 3",
        now, now,
      )
      for (const row of rows) await this.process(row)
    } finally {
      this.running = false
    }
  }

  private async process(row: MediaRow) {
    const lockUntil = Date.now() + 180_000
    const locked = await this.db.run(
      "UPDATE interview_media SET status = 'processing', next_at = ? WHERE id = ? AND status = ? AND next_at = ?",
      lockUntil, row.id, row.status, row.next_at,
    )
    if (!locked) return
    try {
      if (row.source_url) {
        const { bytes, mime } = await this.fetchRecording(row.source_url)
        await this.objects.put(row.object_key, bytes, mime)
        await this.db.run("UPDATE interview_media SET mime = ?, source_url = NULL, status = 'queued', next_at = ? WHERE id = ?",
          mime, Date.now(), row.id)
        return
      }
      const [interview] = await this.db.rows<{ config: string }>(
        'SELECT v.config FROM interviews i JOIN job_versions v ON i.job_id = v.job_id AND i.job_version = v.version WHERE i.id = ?',
        row.interview_id,
      )
      const tasks = interview && (JSON.parse(interview.config) as { media?: { tasks: MediaTask[] } }).media?.tasks
      const task = tasks?.find((item) => item.id === row.task_key)
      const result = await analyzeMedia({
        kind: row.kind, mime: row.mime || '', duration: row.duration_ms || 0, instruction: task?.instruction,
        actionRule: task?.actionRule, actionPoints: task?.poseCheck ? undefined : task?.actionPoints,
        expressionRule: task?.expressionRule, expressionPoints: task?.expressionPoints,
        includeAudio: task?.recordAudio,
        read: () => this.objects.get(row.object_key),
      })
      const local: MediaAnalysis | undefined = task?.poseCheck && row.analysis ? JSON.parse(row.analysis) : undefined
      if (local) {
        result.actionScore = local.actionScore
        result.findings = [...local.findings, ...result.findings].sort((a, b) => a.atMs - b.atMs)
        if (local.note && result.note) result.note = local.note + ' ' + result.note
      }
      const needsReview = Boolean((task?.actionPoints && !result.actionScore) || (task?.expressionPoints && !result.expressionScore))
      await this.db.run('UPDATE interview_media SET status = ?, analysis = ? WHERE id = ? AND next_at = ?',
        result.findings.length && !needsReview ? 'done' : 'review', JSON.stringify(result), row.id, lockUntil)
    } catch {
      const attempts = row.attempts + 1
      if (attempts >= 3) await this.review(row, '素材分析或录音归档未完成，请人工核对')
      else await this.db.run('UPDATE interview_media SET status = ?, attempts = ?, next_at = ? WHERE id = ? AND next_at = ?',
        row.source_url ? 'record_pending' : 'queued', attempts, Date.now() + attempts * 8000, row.id, lockUntil)
    }
  }
}
