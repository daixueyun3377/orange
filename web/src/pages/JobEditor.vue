<script setup lang="ts">
import { computed } from 'vue'
import MediaSettings from './MediaSettings.vue'
import OralQuestionsEditor from './OralQuestionsEditor.vue'
import { channelNames, type Channel, type Job } from '../api'

const props = defineProps<{ job: Job; busy: boolean }>()
const emit = defineEmits<{ save: []; publish: []; close: [] }>()
const channels = Object.keys(channelNames) as Channel[]
const selected = computed(() => props.job.stages.flatMap((stage) => stage.channels))
const photoCount = computed(() => props.job.media?.tasks.filter((task) => task.kind === 'photo').length ?? 0)
const oralChannels = [
  { channel: 'video', key: 'videoQuestions', title: '视频面试' },
  { channel: 'phone', key: 'phoneQuestions', title: '电话面试' },
] as const
type QuestionKey = (typeof oralChannels)[number]['key']
const sharedChannels = computed(() => oralChannels.filter(
  ({ channel, key }) => selected.value.includes(channel) && props.job[key] === undefined,
))
function addQuestion() {
  props.job.questionnaire.push({
    id: crypto.randomUUID(),
    text: '',
    type: 'single',
    options: ['', ''],
    answer: '',
    rubric: '',
    points: 10,
  })
}
function switchType(index: number) {
  const question = props.job.questionnaire[index]
  question.answer = ''
  if (question.type === 'single' && !question.options.length) question.options = ['', '']
}
function editOption(index: number, option: number, value: string) {
  const question = props.job.questionnaire[index]
  if (question.answer === question.options[option]) question.answer = value
  question.options[option] = value
}
function removeOption(index: number, option: number) {
  const question = props.job.questionnaire[index]
  if (question.answer === question.options[option]) question.answer = ''
  question.options.splice(option, 1)
}
function setQuestionSource(key: QuestionKey, event: Event) {
  const source = (event.target as HTMLSelectElement).value
  if (source === 'custom') props.job[key] = props.job.oral.map((question) => ({ ...question }))
  else delete props.job[key]
}
function setPhoneAnalysis(event: Event) {
  const config = props.job.media ??= { tasks: [], phoneAnalysis: false }
  config.phoneAnalysis = (event.target as HTMLInputElement).checked
}
function toggle(stageIndex: number, channel: Channel) {
  const stage = props.job.stages[stageIndex]
  const at = stage.channels.indexOf(channel)
  if (at >= 0) stage.channels.splice(at, 1)
  else stage.channels.push(channel)
}
function move(index: number, direction: number) {
  const stages = props.job.stages
  const next = index + direction
  if (next >= 0 && next < stages.length) [stages[index], stages[next]] = [stages[next], stages[index]]
}
</script>

<template>
  <section class="editor">
    <div class="section-title">
      <div>
        <button class="text-button" @click="emit('close')">← 返回岗位</button>
        <h1>{{ job.id ? '编辑岗位' : '新建岗位' }}</h1>
      </div>
    </div>
    <form @submit.prevent="emit('save')">
      <div class="panel form-grid">
        <label
          >岗位名称<input v-model="job.title" maxlength="100" placeholder="例如：客户成功专员" required
        /></label>
        <label
          >候选人说明<textarea
            v-model="job.description"
            rows="2"
            maxlength="2000"
            placeholder="简要介绍面试安排"
          ></textarea>
        </label>
        <label v-if="selected.includes('video') || selected.includes('phone')" class="wide">
          AI 答疑资料（选填）
          <textarea v-model="job.candidateFaq" rows="3" maxlength="4000" placeholder="填写 AI 可以回答的岗位信息和面试流程，如工作地点、答题时间。"></textarea>
        </label>
      </div>
      <section class="panel editor-section">
        <div class="panel-heading">
          <div>
            <h2>面试流程</h2>
            <p>按候选人实际完成顺序安排环节。</p>
          </div>
          <button
            type="button"
            class="secondary"
            :disabled="job.stages.length >= channels.length"
            @click="job.stages.push({ channels: [], mode: 'all' })"
          >
            添加环节
          </button>
        </div>
        <div v-for="(stage, i) in job.stages" :key="i" class="stage-row">
          <div class="stage-choice">
            <strong>环节 {{ i + 1 }}</strong>
            <label v-for="channel in channels" :key="channel" class="choice">
              <input
                type="checkbox"
                :checked="stage.channels.includes(channel)"
                :disabled="selected.includes(channel) && !stage.channels.includes(channel)"
                @change="toggle(i, channel)"
              />
              {{ channelNames[channel] }}
            </label>
          </div>
          <div class="stage-actions">
            <select v-model="stage.mode" :aria-label="'环节 ' + (i + 1) + ' 完成方式'">
              <option value="all">全部完成</option>
              <option value="any">任选一个</option>
            </select>
            <button type="button" class="subtle" :disabled="!i" @click="move(i, -1)" aria-label="上移">
              ↑
            </button>
            <button
              type="button"
              class="subtle"
              :disabled="i === job.stages.length - 1"
              @click="move(i, 1)"
              aria-label="下移"
            >
              ↓
            </button>
            <button type="button" class="text-button danger" @click="job.stages.splice(i, 1)">删除</button>
          </div>
        </div>
      </section>
      <section v-if="selected.includes('questionnaire')" class="panel editor-section">
        <div class="panel-heading">
          <div>
            <h2>问卷题目</h2>
            <p>单选题按标准答案计分，开放题按评分规则处理。</p>
          </div>
          <button type="button" class="secondary" @click="addQuestion">添加问卷题</button>
        </div>
        <div v-if="!job.questionnaire.length" class="empty-small">暂无问卷题目</div>
        <div v-for="(question, i) in job.questionnaire" :key="question.id" class="question">
          <div class="question-head">
            <strong>第 {{ i + 1 }} 题</strong
            ><button type="button" class="text-button danger" @click="job.questionnaire.splice(i, 1)">
              删除
            </button>
          </div>
          <div class="form-grid">
            <label class="wide"
              >题目<input v-model="question.text" maxlength="500" placeholder="输入候选人看到的题目"
            /></label>
            <label
              >题型<select v-model="question.type" @change="switchType(i)">
                <option value="single">单选题</option>
                <option value="text">开放题</option>
              </select></label
            >
            <label
              >分值<input v-model.number="question.points" type="number" min="1" max="100" required
            /></label>
            <template v-if="question.type === 'single'">
              <div class="wide options">
                <div v-for="(option, j) in question.options" :key="j" class="option-row">
                  <input
                    v-model="question.answer"
                    type="radio"
                    :name="question.id"
                    :value="option"
                    :aria-label="'将选项 ' + (j + 1) + ' 设为标准答案'"
                    :disabled="!option.trim()"
                  />
                  <input
                    :value="option"
                    :aria-label="'选项 ' + (j + 1)"
                    :placeholder="'选项 ' + (j + 1)"
                    maxlength="300"
                    @input="editOption(i, j, ($event.target as HTMLInputElement).value)"
                  />
                  <button
                    type="button"
                    class="subtle"
                    :disabled="question.options.length <= 2"
                    @click="removeOption(i, j)"
                    aria-label="移除选项"
                  >
                    ×
                  </button>
                </div>
                <small>选中左侧圆点可设置标准答案。</small>
                <button
                  type="button"
                  class="text-button"
                  :disabled="question.options.length >= 8"
                  @click="question.options.push('')"
                >
                  添加选项
                </button>
              </div>
            </template>
            <label v-else class="wide"
              >评分规则<textarea
                v-model="question.rubric"
                rows="2"
                maxlength="2000"
                placeholder="描述满分和部分得分条件"
              ></textarea>
            </label>
          </div>
        </div>
      </section>
      <section v-if="sharedChannels.length" class="panel editor-section" aria-labelledby="shared-questions">
        <div class="panel-heading">
          <div>
            <h2 id="shared-questions">通用口头题</h2>
            <p>当前使用渠道：{{ sharedChannels.map(({ title }) => title).join('、') }}。</p>
          </div>
        </div>
        <OralQuestionsEditor :questions="job.oral" />
      </section>
      <template v-for="{ channel, key, title } in oralChannels" :key="channel">
        <section v-if="selected.includes(channel) || (channel === 'video' ? job.media?.tasks.some((task) => task.kind === 'video_clip') : job.media?.phoneAnalysis)"
          class="panel editor-section" :aria-labelledby="channel + '-settings'">
          <h2 :id="channel + '-settings'">{{ channel === 'phone' && job.phoneTransport === 'online' ? '在线语音面试' : title }}</h2>
          <template v-if="selected.includes(channel)">
            <label v-if="channel === 'phone'" class="question-source">语音接入方式
              <select :value="job.phoneTransport || 'carrier'" @change="job.phoneTransport = ($event.target as HTMLSelectElement).value as 'online' | 'carrier'">
                <option value="online">小程序内语音</option>
                <option value="carrier">预约电话外呼</option>
              </select>
            </label>
            <label class="question-source">题目来源
              <select :value="job[key] === undefined ? 'shared' : 'custom'" @change="setQuestionSource(key, $event)">
                <option value="shared">使用通用口头题</option>
                <option value="custom">单独配置</option>
              </select>
            </label>
            <template v-if="job[key]">
              <p class="setting-note">切回通用口头题会清除本渠道的独立题目。</p>
              <OralQuestionsEditor :questions="job[key]" />
            </template>
          </template>
          <p v-else class="setting-note">
            此渠道已从流程移除。发布前请清除下方设置，或重新启用此渠道。
          </p>
          <MediaSettings v-if="channel === 'video'" :job="job" kind="video_clip" :enabled="selected.includes('video')" />
          <label v-else-if="job.phoneTransport !== 'online'" class="analysis-check">
            <input type="checkbox" :checked="job.media?.phoneAnalysis || false" @change="setPhoneAnalysis">
            启用电话录音与语气分析
          </label>
        </section>
      </template>
      <section v-if="selected.includes('photo') || photoCount" class="panel editor-section" aria-labelledby="photo-settings">
        <h2 id="photo-settings">拍照配置</h2>
        <p v-if="!selected.includes('photo')" class="setting-note">现有拍照任务会保留为独立入口。勾选环节中的「拍照任务」后才计入面试进度。</p>
        <MediaSettings :job="job" kind="photo" :enabled="selected.includes('photo')" />
      </section>
      <section v-if="job.stages.length" class="panel editor-section" aria-labelledby="flow-summary">
        <div class="panel-heading">
          <div><h2 id="flow-summary">发布前确认</h2></div>
        </div>
        <ol class="summary-list">
          <li v-for="(stage, index) in job.stages" :key="index">
            {{ stage.channels.map((channel) => channel === 'phone' && job.phoneTransport === 'online' ? '在线语音面试' : channelNames[channel]).join(stage.mode === 'any' ? ' / ' : ' + ') || '待配置' }}
            <small v-if="stage.channels.length > 1">{{ stage.mode === 'any' ? '任选其一' : '全部完成' }}</small>
          </li>
        </ol>
        <ul class="summary-list">
          <li v-if="selected.includes('questionnaire')">问卷 · {{ job.questionnaire.length }} 题</li>
          <template v-for="{ channel, key, title } in oralChannels" :key="channel">
            <li v-if="selected.includes(channel)">
              {{ channel === 'phone' && job.phoneTransport === 'online' ? '在线语音面试' : title }} · {{ job[key] === undefined ? '通用口头题' : '独立题目' }} · {{ (job[key] ?? job.oral).length }} 题
              <template v-if="channel === 'video' && job.media?.tasks.some((task) => task.kind === 'video_clip')"> · {{ job.media.tasks.filter((task) => task.kind === 'video_clip').length }} 项短片任务</template>
              <template v-if="channel === 'phone' && job.phoneTransport !== 'online' && job.media?.phoneAnalysis"> · 启用录音与语气分析</template>
            </li>
          </template>
          <li v-if="selected.includes('photo') || photoCount">{{ selected.includes('photo') ? '拍照任务' : '独立拍照' }} · {{ photoCount }} 项</li>
        </ul>
      </section>
      <div class="editor-footer">
        <button class="secondary" type="submit" :disabled="busy">保存草稿</button
        ><button class="primary" type="button" :disabled="busy" @click="emit('publish')">保存并发布</button>
      </div>
    </form>
  </section>
</template>

<style scoped>
.question-source { max-width: 320px; margin: 12px 0; }
.analysis-check { display: flex; align-items: center; gap: 8px; margin: 12px 0 0; }
.setting-note { margin: 12px 0; }
.summary-list { margin: 8px 0; padding-left: 22px; }
.summary-list li + li { margin-top: 5px; }
.summary-list small { margin-left: 6px; }
</style>
