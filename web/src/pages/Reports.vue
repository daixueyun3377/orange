<script setup lang="ts">
import { reactive, ref } from 'vue'
import MediaReport from './MediaReport.vue'
import { api, channelNames, dateLabel, statuses, type Channel, type Report } from '../api'
const props = defineProps<{ reports: Report[]; active: Report | null; busy: boolean }>()
const emit = defineEmits<{
  select: [id: string]
  reload: []
  renew: [id: string]
  updated: [report: Report]
}>()
const editing = ref<Channel | ''>('')
const scores = reactive<Record<string, number | null>>({})
const note = ref('')
const error = ref('')
const saving = ref(false)
function select(id: string) {
  editing.value = ''
  emit('select', id)
}
function edit(channel: Channel) {
  editing.value = channel
  note.value = props.active?.steps[channel]?.reviewNote || ''
  error.value = ''
  for (const key of Object.keys(scores)) delete scores[key]
  for (const score of props.active?.steps[channel]?.scores ?? []) scores[score.questionId] = score.score
}
async function save(id: string, channel: Channel) {
  error.value = ''
  saving.value = true
  try {
    const result = await api<Report>('admin/interviews/' + id + '/' + channel + '/review', 'POST', {
      scores,
      note: note.value,
    })
    editing.value = ''
    emit('updated', result)
  } catch (err) {
    error.value = (err as Error).message
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <div class="section-title">
    <div>
      <h1>面试记录</h1>
      <p>查看候选人进度、回答和评分结果。</p>
    </div>
    <button class="secondary" @click="emit('reload')" :disabled="busy">刷新</button>
  </div>
  <div class="panel table-panel">
    <div v-if="!reports.length" class="empty">
      <strong>暂无面试记录</strong>
      <p>从岗位发出邀请后，这里会显示候选人的进度。</p>
    </div>
    <table v-else>
      <thead>
        <tr>
          <th>候选人</th>
          <th>岗位</th>
          <th>流程状态</th>
          <th>邀请时间</th>
          <th></th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="report in reports" :key="report.id" :class="{ 'active-row': active?.id === report.id }">
          <td>
            <strong>{{ report.candidate }}</strong>
          </td>
          <td>
            {{ report.title }} <small>第 {{ report.version }} 版</small>
          </td>
          <td>
            <span class="badge" :class="{ good: report.finished }">{{
              report.finished ? '已提交' : report.started ? '进行中' : '未开始'
            }}</span>
          </td>
          <td>{{ dateLabel(report.createdAt) }}</td>
          <td>
            <button class="text-button" @click="select(report.id)">查看报告</button>
          </td>
        </tr>
      </tbody>
    </table>
  </div>
  <section v-if="active" class="panel report-detail">
    <div class="panel-heading">
      <div>
        <h2>{{ active.candidate }} · {{ active.title }}</h2>
        <p>使用第 {{ active.version }} 版岗位配置</p>
      </div>
      <button class="secondary" :disabled="busy" @click="emit('renew', active.id)">重新生成邀请</button>
    </div>
    <div v-if="!Object.keys(active.steps).length" class="empty-small">候选人尚未开始作答。</div>
    <template v-for="(step, channel) in active.steps" :key="channel">
      <article v-if="step" class="report-step">
        <div class="panel-heading">
          <div>
            <h3>
              {{ channel === 'phone' && step.onlineCall ? '在线语音面试' : channelNames[channel] }}
              <span class="badge">{{ statuses[step.status] || step.status }}</span>
            </h3>
            <p v-if="step.max">
              已计分 {{ step.total ?? '—' }} / {{ step.max
              }}<span v-if="step.scoreSource === 'human'"> · 已人工复核</span>
            </p>
            <p v-if="step.scheduledAt">预约时间 {{ dateLabel(step.scheduledAt) }}（北京时间）</p>
            <p v-if="step.error">{{ step.error }}</p>
          </div>
          <button v-if="step.scores && editing !== channel" class="secondary" @click="edit(channel)">
            人工复核
          </button>
        </div>
        <form
          v-if="editing === channel && step.scores"
          class="review"
          @submit.prevent="save(active.id, channel)"
        >
          <label v-for="score in step.scores" :key="score.questionId"
            >{{ score.title }}（满分 {{ score.max }}）
            <input
              v-model.number="scores[score.questionId]"
              type="number"
              min="0"
              :max="score.max"
              step="any"
              required
            />
          </label>
          <label>复核说明<textarea v-model="note" rows="2" maxlength="2000" required></textarea></label>
          <p v-if="error" role="alert" class="error">{{ error }}</p>
          <div class="actions">
            <button type="submit" class="primary" :disabled="saving">保存复核</button
            ><button type="button" class="secondary" @click="editing = ''">取消</button>
          </div>
        </form>
        <ul v-else-if="step.scores" class="score-list">
          <li v-for="score in step.scores" :key="score.questionId">
            <div>
              <strong>{{ score.title }}</strong
              ><span>{{ score.score ?? '待评分' }} / {{ score.max }}</span>
            </div>
            <p>{{ score.reason }}</p>
            <blockquote v-if="score.evidence">{{ score.evidence }}</blockquote>
          </li>
        </ul>
        <p v-if="step.reviewNote">
          复核说明：{{ step.reviewNote }}<span v-if="step.reviewedBy">（{{ step.reviewedBy }}）</span>
        </p>
        <details v-if="step.turns?.length">
          <summary>查看逐轮对话</summary>
          <p v-for="turn in step.turns" :key="turn.id">
            <strong>{{ turn.role === 'ai' ? 'AI 面试官' : '候选人' }}</strong> {{ turn.text }}
          </p>
        </details>
      </article>
    </template>
    <MediaReport :key="active.id" :interview-id="active.id" />
  </section>
</template>
