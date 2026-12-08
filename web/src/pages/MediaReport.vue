<script setup lang="ts">
import { onBeforeUnmount, reactive, ref, watch } from 'vue'
import { api, mediaBlob } from '../api'
type Item = {
  id: string; kind: string; status: string; mode?: string; taskKey?: string; playable: boolean
  analysis?: {
    note?: string
    findings?: {atMs: number; category: string; observation: string}[]
    actionScore?: {score: number; max: number; atMs: number; source?: 'device'}
    expressionScore?: {score: number; max: number; atMs: number}
    review?: {action?: number; expression?: number; note: string}
  }
}
type Report = {
  items: Item[]
  tasks: {id: string; instruction: string; referenceId?: string; question?: string; actionPoints?: number; expressionPoints?: number}[]
  phoneAnalysis: boolean
}
const props = defineProps<{ interviewId: string }>()
const report = ref<Report>()
const busy = ref(false)
const error = ref('')
const urls = reactive<Record<string,string>>({})
const editing = ref('')
const saving = ref(false)
const review = reactive<{action?: number; expression?: number; note: string}>({note: ''})
const types: Record<string,string> = {photo:'确认照片',video_clip:'动作短片',phone_audio:'电话录音',online_audio:'在线语音录音（候选人原声）'}
const statuses: Record<string,string> = {queued:'等待分析',processing:'分析中',done:'已就绪',review:'待人工复核',record_pending:'等待归档',expired:'已清理'}
const categories: Record<string,string> = {pose:'姿势',action:'动作',expression:'表情观察',delivery:'表达方式',pause:'停顿'}
let revision = 0
let mounted = true
function dispose() {
  for (const key of Object.keys(urls)) {
    URL.revokeObjectURL(urls[key])
    delete urls[key]
  }
}
async function load() {
  const current = ++revision
  busy.value = true
  error.value = ''
  try {
    const result = await api<Report>('admin/interviews/' + props.interviewId + '/media')
    if (mounted && current === revision) {
      report.value = result
      for (const item of result.items) if (!item.playable && urls[item.id]) {
        URL.revokeObjectURL(urls[item.id])
        delete urls[item.id]
      }
    }
  } catch (err) {
    if (mounted && current === revision) error.value = (err as Error).message
  } finally { if (current === revision) busy.value = false }
}
async function display(item: Item) {
  if (urls[item.id]) return
  const interview = props.interviewId
  error.value = ''
  try {
    const file = await mediaBlob('interviews/' + interview + '/media/' + item.id)
    if (!mounted || interview !== props.interviewId || urls[item.id]) return
    urls[item.id] = URL.createObjectURL(file)
    const task = report.value?.tasks.find((task) => task.id === item.taskKey)
    if (task?.referenceId && !urls[task.referenceId] && item.kind === 'photo') {
      const sample = await mediaBlob('media/references/' + task.referenceId)
      if (mounted && interview === props.interviewId && !urls[task.referenceId]) urls[task.referenceId] = URL.createObjectURL(sample)
    }
  } catch (err) { if (mounted) error.value = (err as Error).message }
}
function reference(item: Item) {
  const id = report.value?.tasks.find((task) => task.id === item.taskKey)?.referenceId
  return id ? urls[id] : undefined
}
function jump(id: string, offset: number) {
  const element = document.getElementById('media-player-' + id)
  if (element instanceof HTMLMediaElement) element.currentTime = offset / 1000
}
function taskFor(item: Item) { return report.value?.tasks.find((task) => task.id === item.taskKey) }
function edit(item: Item) {
  editing.value = item.id
  review.action = item.analysis?.review?.action ?? item.analysis?.actionScore?.score
  review.expression = item.analysis?.review?.expression ?? item.analysis?.expressionScore?.score
  review.note = item.analysis?.review?.note || ''
}
async function save(item: Item) {
  const id = props.interviewId
  saving.value = true
  error.value = ''
  try {
    const next = await api<Report>('admin/interviews/' + id + '/media/' + item.id + '/review', 'PUT', review)
    if (id === props.interviewId) {
      report.value = next
      editing.value = ''
    }
  } catch (err) {
    if (id === props.interviewId) error.value = (err as Error).message
  } finally { saving.value = false }
}
watch(() => props.interviewId, () => { dispose(); editing.value = ''; report.value = undefined; void load() }, {immediate: true})
onBeforeUnmount(() => { mounted = false; dispose() })
</script>

<template>
  <section v-if="error || report?.items.length || report?.tasks.length || report?.phoneAnalysis" class="report-step">
    <div class="panel-heading"><div><h3>面试素材与观察</h3><p>模型观察供人工复核，面试分数沿用岗位评分规则。</p></div>
      <button class="secondary" :disabled="busy" @click="load">刷新素材</button>
    </div>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <p v-if="report && !report.items.length">暂未收到素材。</p>
    <article v-for="item in report?.items" :key="item.id" class="media-result">
      <div class="panel-heading"><strong>{{ types[item.kind] }} <span v-if="item.mode === 'auto'" class="badge">自动拍照</span> <span class="badge">{{ statuses[item.status] || item.status }}</span></strong>
        <button v-if="item.playable && !urls[item.id]" type="button" class="secondary compact" @click="display(item)">查看素材</button>
      </div>
      <p v-if="taskFor(item)?.question">关联视频题目 · {{ taskFor(item)?.question }}</p>
      <p v-if="item.taskKey">{{ taskFor(item)?.instruction }}</p>
      <div v-if="urls[item.id] && item.kind === 'photo'" class="media-pair">
        <figure v-if="reference(item)"><img :src="reference(item)" alt="参考图"><figcaption>参考图</figcaption></figure>
        <figure><img :src="urls[item.id]" alt="候选人确认的照片"><figcaption>候选人照片</figcaption></figure>
      </div>
      <video v-if="urls[item.id] && item.kind === 'video_clip'" :id="'media-player-' + item.id" :src="urls[item.id]" controls playsinline></video>
      <audio v-if="urls[item.id] && (item.kind === 'phone_audio' || item.kind === 'online_audio')" :id="'media-player-' + item.id" :src="urls[item.id]" controls></audio>
      <p v-if="item.analysis?.actionScore">动作建议分 {{ item.analysis.actionScore.score }} / {{ item.analysis.actionScore.max }}
        · {{ item.analysis.actionScore.source === 'device' ? '端侧姿势' : '模型观察' }} · {{ (item.analysis.actionScore.atMs / 1000).toFixed(1) }} 秒</p>
      <p v-if="item.analysis?.expressionScore">可观察表情建议分 {{ item.analysis.expressionScore.score }} / {{ item.analysis.expressionScore.max }}
        · {{ (item.analysis.expressionScore.atMs / 1000).toFixed(1) }} 秒</p>
      <p v-if="item.analysis?.review">人工复核
        <span v-if="item.analysis.review.action !== undefined"> · 动作 {{ item.analysis.review.action }} / {{ taskFor(item)?.actionPoints }}</span>
        <span v-if="item.analysis.review.expression !== undefined"> · 表情表现 {{ item.analysis.review.expression }} / {{ taskFor(item)?.expressionPoints }}</span>
        · {{ item.analysis.review.note }}
      </p>
      <p v-if="item.analysis?.note">{{ item.analysis.note }}</p>
      <ul v-if="item.analysis?.findings?.length"><li v-for="(finding, index) in item.analysis.findings" :key="index">
        <button class="text-button" :disabled="!urls[item.id]" @click="jump(item.id, finding.atMs)">{{ (finding.atMs / 1000).toFixed(1) }} 秒</button>
        {{ categories[finding.category] || '观察' }} · {{ finding.observation }}
      </li></ul>
      <form v-if="editing === item.id" class="review" @submit.prevent="save(item)">
        <label v-if="taskFor(item)?.actionPoints">动作分
          <input v-model.number="review.action" type="number" min="0" :max="taskFor(item)?.actionPoints" step="any" required>
        </label>
        <label v-if="taskFor(item)?.expressionPoints">表情表现分
          <input v-model.number="review.expression" type="number" min="0" :max="taskFor(item)?.expressionPoints" step="any" required>
        </label>
        <label>复核说明<textarea v-model="review.note" required maxlength="2000"></textarea></label>
        <div class="actions">
          <button class="primary" :disabled="saving">保存画面复核</button>
          <button type="button" class="secondary" :disabled="saving" @click="editing = ''">取消</button>
        </div>
      </form>
      <button v-else-if="item.playable && ['done', 'review'].includes(item.status) && (taskFor(item)?.actionPoints || taskFor(item)?.expressionPoints)"
        type="button" class="secondary compact" @click="edit(item)">复核画面评分</button>
    </article>
  </section>
</template>

<style scoped>
.media-result{padding:12px 0;border-bottom:1px solid #eee6dc}.media-result video{width:min(100%,400px);display:block;margin:8px 0}.media-result audio{width:min(100%,400px);margin:8px 0}
.media-pair{display:flex;gap:10px;flex-wrap:wrap}.media-pair figure{margin:8px 0;font-size:13px}.media-pair img{display:block;width:min(240px,100%);max-height:200px;object-fit:contain;border-radius:6px;background:#f9f2ea}
</style>
