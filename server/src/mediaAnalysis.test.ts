import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { analyzeMedia } from './mediaAnalysis.js'

const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg'
const ffprobe = process.env.FFPROBE_PATH || 'ffprobe'
const hasMediaTools = [ffmpeg, ffprobe].every((tool) => spawnSync(tool, ['-version']).status === 0)

function sample(args: string[]) {
  const result = spawnSync(ffmpeg, ['-nostdin', '-loglevel', 'error', ...args, 'pipe:1'])
  assert.equal(result.status, 0, result.stderr.toString())
  return result.stdout
}

test('多模态分析仅接收候选人独立声道，短片评分需要有效的动作证据', { skip: !hasMediaTools }, async (t) => {
  const previousKey = process.env.MEDIA_OMNI_API_KEY
  const previousChannel = process.env.AICCS_CANDIDATE_AUDIO_CHANNEL
  process.env.MEDIA_OMNI_API_KEY = 'test-model-key'
  process.env.AICCS_CANDIDATE_AUDIO_CHANNEL = '1'
  t.after(() => {
    if (previousKey === undefined) delete process.env.MEDIA_OMNI_API_KEY
    else process.env.MEDIA_OMNI_API_KEY = previousKey
    if (previousChannel === undefined) delete process.env.AICCS_CANDIDATE_AUDIO_CHANNEL
    else process.env.AICCS_CANDIDATE_AUDIO_CHANNEL = previousChannel
  })

  const reply = (value: object) => new Response('data: ' + JSON.stringify({
    choices: [{ delta: { content: JSON.stringify(value) } }],
  }) + '\n\ndata: [DONE]\n\n')
  const phone = (channels: number) => sample([
    '-f', 'lavfi', '-i', 'sine=frequency=500:duration=1', '-ac', String(channels), '-f', 'wav',
  ])
  const clip = sample([
    '-f', 'lavfi', '-i', 'color=size=160x120:duration=1', '-f', 'lavfi', '-i', 'sine=frequency=500:duration=1',
    '-c:v', 'mpeg4', '-c:a', 'aac',
    '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4',
  ])
  const mock = t.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => {
    const body = JSON.parse(options.body as string)
    const source = body.messages[1].content[0]
    if (source.type === 'input_audio') {
      assert.equal(source.input_audio.format, 'mp3')
      const bytes = Buffer.from(source.input_audio.data.split(',')[1], 'base64')
      const probe = spawnSync(ffprobe, ['-v', 'error', '-show_entries', 'stream=channels', '-of', 'csv=p=0', 'pipe:0'], { input: bytes })
      assert.equal(probe.stdout.toString().trim(), '1')
      return reply({ findings: [
        { atMs: 100, category: 'pause', observation: '回答中出现停顿' },
        { atMs: 300, category: 'action', observation: '错误类别' },
      ], actionScore: { score: 1, atMs: 100 } })
    }
    assert.equal(source.type, 'video_url')
    assert.match(source.video_url.url, /^data:;base64,/)
    const bytes = Buffer.from(source.video_url.url.split(',')[1], 'base64')
    const probe = spawnSync(ffprobe, ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', 'pipe:0'], { input: bytes })
    const includeAudio = body.messages[0].content.includes('如果确实有清晰音轨')
    assert.equal(probe.stdout.toString().trim(), includeAudio ? 'aac' : '')
    return reply({ findings: [
      { atMs: 200, category: 'action', observation: '候选人举起左臂' },
      { atMs: 100, category: 'expression', observation: '候选人微笑' },
      { atMs: 300, category: 'delivery', observation: '候选人放慢语速' },
      { atMs: 2000, category: 'pose', observation: '超出素材时长' },
    ], actionScore: { score: 4, atMs: 200 }, expressionScore: { score: 2, atMs: 100 } })
  })

  const phoneInput = { kind: 'phone_audio', mime: 'audio/wav', duration: 1000 }
  assert.match((await analyzeMedia({ ...phoneInput, read: async () => phone(1) })).note || '', /缺少可独立/)
  assert.equal(mock.mock.callCount(), 0)
  const audio = await analyzeMedia({ ...phoneInput, read: async () => phone(2) })
  assert.deepEqual(audio.findings.map((finding) => finding.category), ['pause'])
  assert.equal(audio.actionScore, undefined)

  const video = { kind: 'video_clip', mime: 'video/mp4', duration: 1000, read: async () => clip, actionRule: '举起左臂得分' }
  const result = await analyzeMedia({ ...video, actionPoints: 5 })
  assert.deepEqual(result.findings.map((finding) => finding.category), ['expression', 'action'])
  assert.deepEqual(result.actionScore, { score: 4, max: 5, atMs: 200 })
  assert.equal((await analyzeMedia({ ...video, actionPoints: 3 })).actionScore, undefined)
  const expression = await analyzeMedia({ ...video, includeAudio: true, expressionRule: '演示迎宾时可见微笑', expressionPoints: 3 })
  assert.deepEqual(expression.expressionScore, { score: 2, max: 3, atMs: 100 })
  assert.ok(expression.findings.some((item) => item.category === 'delivery'))
})
