<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue'
import { api, mediaBlob, type Job, type MediaTask } from '../api'

const props = defineProps<{ job: Job; kind: MediaTask['kind']; enabled?: boolean }>()
const tasks = computed(() => props.job.media?.tasks.filter((task) => task.kind === props.kind) ?? [])
const error = ref('')
const working = ref('')
const previews = reactive<Record<string, string>>({})
const markers = reactive<Record<string, {index: number; x: number; y: number}[]>>({})
let mounted = true
const label = {11:'左肩',12:'右肩',13:'左肘',14:'右肘',15:'左腕',16:'右腕'} as Record<number,string>

function settings() {
  return props.job.media ??= { tasks: [], phoneAnalysis: false }
}
function add() {
  const kind = props.kind
  settings().tasks.push({ id: crypto.randomUUID(), kind, instruction: '', ...(kind === 'video_clip' ? { actionPoints: 10, observe: false } : {}) })
}
function remove(id: string) {
  const config = settings()
  config.tasks = config.tasks.filter((task) => task.id !== id)
}
function setActionSource(task: MediaTask, event: Event) {
  const selected = (event.target as HTMLSelectElement).value
  if (selected === 'device') {
    task.poseCheck = { side: 'right', holdMs: 1000 }
    task.actionRule = undefined
  } else {
    task.poseCheck = undefined
    task.actionRule = selected === 'model' ? '' : undefined
  }
  task.observe = selected === 'observe' || selected === 'model'
  if (selected === 'device' || selected === 'model') task.actionPoints ??= 10
}
function setPreview(taskId: string, photo: Blob) {
  if (previews[taskId]) URL.revokeObjectURL(previews[taskId])
  previews[taskId] = URL.createObjectURL(photo)
}
watch(() => tasks.value.map((task) => task.id + ':' + (task.referenceId || '')).join(','), async () => {
  for (const id of Object.keys(previews)) {
    if (!tasks.value.some((task) => task.id === id && task.referenceId)) {
      URL.revokeObjectURL(previews[id])
      delete previews[id]
    }
  }
  for (const task of tasks.value) {
    if (!task.referenceId || previews[task.id]) continue
    const referenceId = task.referenceId
    try {
      const blob = await mediaBlob('media/references/' + referenceId)
      if (mounted && tasks.value.some((item) => item.id === task.id && item.referenceId === referenceId) &&
        !previews[task.id]) setPreview(task.id, blob)
    } catch { if (mounted) error.value = '已有参考图未能加载，请检查保存的文件。' }
  }
}, { immediate: true })

async function imageAt(url: string) {
  const image = new Image()
  image.src = url
  await image.decode()
  return image
}
async function normalize(file: File) {
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type) || file.size > 12 * 1024 * 1024)
    throw new Error('请选择 12 MB 以内的 JPEG、PNG 或 WebP 图片')
  const url = URL.createObjectURL(file)
  try {
    const image = await imageAt(url)
    const canvas = document.createElement('canvas')
    const scale = Math.min(1, 1280 / Math.max(image.naturalWidth, image.naturalHeight))
    canvas.width = Math.round(image.naturalWidth * scale)
    canvas.height = Math.round(image.naturalHeight * scale)
    const context = canvas.getContext('2d')
    if (!context) throw new Error('图片无法转换')
    context.fillStyle = '#fff'
    context.fillRect(0, 0, canvas.width, canvas.height)
    context.drawImage(image, 0, 0, canvas.width, canvas.height)
    const photo = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.88))
    if (!photo) throw new Error('图片无法转换')
    return photo
  } finally { URL.revokeObjectURL(url) }
}
async function upload(task: MediaTask, event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file || working.value) return
  error.value = ''
  working.value = task.id
  try {
    const photo = await normalize(file)
    const form = new FormData()
    form.append('file', photo, 'reference.jpg')
    const { referenceId } = await api<{ referenceId: string }>('admin/media/references', 'POST', form)
    if (!mounted) return
    task.referenceId = referenceId
    task.pose = undefined
    markers[task.id] = []
    setPreview(task.id, photo)
  } catch (err) { error.value = (err as Error).message }
  finally { working.value = '' }
}
async function detect(task: MediaTask) {
  if (working.value || !previews[task.id]) return
  working.value = task.id
  error.value = ''
  try {
    const image = await imageAt(previews[task.id])
    const { referencePoints } = await import('../pose')
    const result = await referencePoints(image)
    if (!mounted) return
    const left = [11, 12, 13, 15].every((index) => result.points[index])
    const right = [11, 12, 14, 16].every((index) => result.points[index])
    if (!left && !right) throw new Error('未找到完整的肩、肘、手腕，请更换清晰参考图')
    task.pose = { points: result.points, side: left && right ? 'both' : left ? 'left' : 'right', mirrorAllowed: false }
    markers[task.id] = result.markers
  } catch (err) {
    task.pose = undefined
    error.value = (err as Error).message
  } finally { working.value = '' }
}
function validSide(task: MediaTask, side: 'left' | 'right' | 'both') {
  const indexes = side === 'left' ? [13,15] : side === 'right' ? [14,16] : [13,14,15,16]
  return indexes.every((index) => task.pose?.points[index])
}
onBeforeUnmount(() => {
  mounted = false
  Object.values(previews).forEach((url) => URL.revokeObjectURL(url))
})
</script>

<template>
  <section class="editor-section">
    <div class="panel-heading"><div v-if="kind === 'photo'"><p>候选人按指引拍照，预览后确认上传。</p></div><div v-else><h3>视频短片</h3><p>候选人确认后上传，分析结果供人工复核。</p></div></div>
    <div v-for="task in tasks" :key="task.id" class="question">
      <div class="question-head"><strong>{{ task.kind === 'photo' ? '引导拍照' : '动作短片' }}</strong><button type="button" class="text-button danger" :disabled="Boolean(working)" @click="remove(task.id)">删除任务</button></div>
      <div class="form-grid">
        <label class="wide">动作说明<input v-model="task.instruction" maxlength="500" placeholder="例如：右手举到肩膀上方"></label>
        <template v-if="task.kind === 'video_clip'">
          <label>关联视频题目
            <select v-model="task.questionId">
              <option :value="undefined">独立拍摄任务</option>
              <option v-for="(question, index) in job.videoQuestions ?? job.oral" :key="question.id" :value="question.id">
                第 {{ index + 1 }} 题 · {{ question.text || '题目待填写' }}
              </option>
            </select>
          </label>
          <label>动作评分方式
            <select :value="task.poseCheck ? 'device' : task.actionRule !== undefined ? 'model' : task.observe !== false ? 'observe' : 'off'" @change="setActionSource(task, $event)">
              <option value="off">只记录素材</option>
              <option value="observe">模型观察（不评分）</option>
              <option value="device">端侧检测举手</option>
              <option value="model">模型分析实操</option>
            </select>
          </label>
          <template v-if="task.poseCheck">
            <label>举手部位<select v-model="task.poseCheck.side"><option value="left">左手</option><option value="right">右手</option></select></label>
            <label>保持时长（毫秒）<input v-model.number="task.poseCheck.holdMs" type="number" min="500" max="5000" step="100" required></label>
          </template>
          <label v-else-if="task.actionRule !== undefined">实操评分规则<textarea v-model="task.actionRule" maxlength="1500" rows="2" placeholder="例如：指向正确的安全开关得满分"></textarea></label>
          <label v-if="task.poseCheck || task.actionRule !== undefined">动作满分<input v-model.number="task.actionPoints" type="number" min="1" max="100" required></label>
          <label>可观察表情评分规则（选填）<textarea v-model="task.expressionRule" maxlength="1500" rows="2" placeholder="仅填写岗位情境中可回放核实的行为，如迎宾演示时是否微笑"></textarea></label>
          <label v-if="task.expressionRule?.trim()">表情表现满分<input v-model.number="task.expressionPoints" type="number" min="1" max="100" required></label>
          <label class="media-check"><input v-model="task.recordAudio" type="checkbox">短片包含候选人的声音</label>
        </template>
        <label class="wide">上传参考图<input :disabled="Boolean(working)" type="file" accept="image/jpeg,image/png,image/webp" @change="upload(task, $event)"></label>
        <div v-if="previews[task.id]" class="wide">
          <div class="media-reference">
            <img :src="previews[task.id]" alt="参考图">
            <span v-for="point in markers[task.id]" :key="point.index" class="pose-marker"
              :style="{left: point.x * 100 + '%', top: point.y * 100 + '%'}" :title="label[point.index]"></span>
          </div>
          <p v-if="task.pose" class="media-note">已启用自动拍照，检测可用部位以参考图为准。</p>
          <div v-if="task.kind === 'photo'" class="actions">
            <button type="button" class="secondary" :disabled="Boolean(working)" @click="detect(task)">{{ working === task.id ? '处理中…' : '识别参考姿势' }}</button>
            <button v-if="task.pose" type="button" class="text-button" @click="task.pose = undefined; markers[task.id] = []">改为手动拍照</button>
          </div>
        </div>
        <template v-if="task.pose">
          <label>比对部位<select v-model="task.pose.side">
            <option value="both" :disabled="!validSide(task, 'both')">双臂</option>
            <option value="left" :disabled="!validSide(task, 'left')">左臂</option>
            <option value="right" :disabled="!validSide(task, 'right')">右臂</option>
          </select></label>
          <label class="media-check"><input v-model="task.pose.mirrorAllowed" type="checkbox">允许左右互换</label>
        </template>
      </div>
    </div>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <div v-if="enabled" class="actions media-actions">
      <button type="button" class="secondary" :disabled="(job.media?.tasks.length || 0) >= 6" @click="add">{{ kind === 'photo' ? '添加拍照任务' : '添加动作短片' }}</button>
    </div>
  </section>
</template>

<style scoped>
.media-check{display:flex;align-items:center;gap:8px;margin-top:10px}
.media-actions{margin-top:15px}.media-note{margin:5px 0 9px}
.media-reference{position:relative;display:inline-block;max-width:min(100%,340px);background:#f8efe4;border-radius:8px;overflow:hidden}
.media-reference img{display:block;max-width:100%;max-height:250px}
.pose-marker{position:absolute;background:#a73d1d;border:2px solid white;width:11px;height:11px;border-radius:100%;transform:translate(-50%,-50%)}
</style>
