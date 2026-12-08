<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { ElMessage } from 'element-plus'
import { api, channelNames, type Job, type Report } from './api'
import JobEditor from './pages/JobEditor.vue'
import Reports from './pages/Reports.vue'

const loggedIn = ref(Boolean(sessionStorage.getItem('orange-admin')))
const demo = ref(false)
const username = ref('')
const password = ref('')
const tab = ref<'jobs' | 'reports'>('jobs')
const busy = ref(false)
const error = ref('')
const jobs = ref<Job[]>([])
const reports = ref<Report[]>([])
const active = ref<Report | null>(null)
const editor = ref<Job | null>(null)
const inviting = ref<Job | null>(null)
const inviteName = ref('')
const invitePhone = ref('')
const inviteUrl = ref('')
const selectedJobs = computed(() => jobs.value.filter((item) => item.version))
const dialogError = ref('')
const expired = () => {
  loggedIn.value = false
  editor.value = null
  inviting.value = null
  inviteUrl.value = ''
  error.value = '登录已过期，请重新登录'
}

async function perform(work: () => Promise<unknown>) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try {
    await work()
  } catch (err) {
    error.value = (err as Error).message
  } finally {
    busy.value = false
  }
}
async function login() {
  await perform(async () => {
    const session = await api<{ token: string }>('admin/login', 'POST', {
      username: username.value,
      password: password.value,
    })
    sessionStorage.setItem('orange-admin', session.token)
    loggedIn.value = true
    password.value = ''
    await load()
  })
}
function demoLogin() {
  username.value = 'admin'
  password.value = 'OrangeDemo123!'
  void login()
}
function closeEditor() {
  editor.value = null
  error.value = ''
}
function updateReport(report: Report) {
  active.value = report
  void perform(load)
}
async function logout() {
  await perform(async () => {
    try {
      await api('admin/logout', 'POST')
    } finally {
      sessionStorage.removeItem('orange-admin')
      loggedIn.value = false
      editor.value = null
      active.value = null
      inviting.value = null
      inviteUrl.value = ''
    }
  })
}
async function load() {
  const [nextJobs, nextReports] = await Promise.all([
    api<Job[]>('admin/jobs'),
    api<Report[]>('admin/interviews'),
  ])
  jobs.value = nextJobs
  reports.value = nextReports
  if (active.value) active.value = nextReports.find((item) => item.id === active.value?.id) ?? null
}
function edit(job?: Job) {
  editor.value = job
    ? JSON.parse(JSON.stringify(job))
    : {
        title: '',
        description: '',
        stages: [{ channels: ['questionnaire'], mode: 'all' }],
        questionnaire: [],
        oral: [],
        phoneTransport: 'online',
      }
}
async function save(publish = false) {
  const job = editor.value
  if (!job) return
  await perform(async () => {
    const saved = await api<{ id: string }>(
      job.id ? 'admin/jobs/' + job.id : 'admin/jobs',
      job.id ? 'PUT' : 'POST',
      job,
    )
    job.id = saved.id
    if (publish) await api('admin/jobs/' + saved.id + '/publish', 'POST')
    editor.value = null
    await load()
    ElMessage.success(publish ? '岗位已发布' : '草稿已保存')
  })
}
function startInvite(job: Job) {
  inviting.value = job
  inviteName.value = ''
  invitePhone.value = ''
  inviteUrl.value = ''
  dialogError.value = ''
}
async function generateInvite() {
  const job = inviting.value
  if (!job?.id || busy.value) return
  busy.value = true
  dialogError.value = ''
  try {
    const result = await api<{ url: string; autoCopy?: boolean }>('admin/jobs/' + job.id + '/invitations', 'POST', {
      candidate: inviteName.value,
      phone: invitePhone.value,
    })
    if (inviting.value === job) {
      inviteUrl.value = result.url
      if (result.autoCopy) await copyInvite()
    }
    await load()
  } catch (err) {
    dialogError.value = (err as Error).message
  } finally {
    busy.value = false
  }
}
async function selectReport(id: string) {
  await perform(async () => {
    active.value = await api<Report>('admin/interviews/' + id)
  })
}
async function renew(id: string) {
  if (!window.confirm('重新生成将使原邀请和候选人会话失效。确认继续？')) return
  await perform(async () => {
    const result = await api<{ url: string }>('admin/interviews/' + id + '/invitation', 'POST')
    inviteUrl.value = result.url
    dialogError.value = ''
  })
}
async function copyInvite() {
  try {
    await navigator.clipboard.writeText(inviteUrl.value)
    ElMessage.success('链接已复制')
  } catch {
    dialogError.value = '无法自动复制，可以选中链接手动复制。'
  }
}
function closeInvite() {
  inviting.value = null
  inviteUrl.value = ''
}
function navigate(next: 'jobs' | 'reports') {
  tab.value = next
  editor.value = null
  void perform(load)
}
onMounted(async () => {
  window.addEventListener('orange-session-expired', expired)
  try {
    demo.value = (await api<{ demo: boolean }>('health')).demo
  } catch (err) {
    error.value = (err as Error).message
  }
  if (loggedIn.value) await perform(load)
})
onUnmounted(() => window.removeEventListener('orange-session-expired', expired))
</script>

<template>
  <div v-if="!loggedIn" class="login-shell">
    <section class="login-brand">
      <div class="brand"><span class="mark">橙</span><strong>橙子 AI 面试</strong></div>
      <div class="login-intro">
        <h1>把每场面试<br />安排得更清楚。</h1>
        <p>统一配置问卷、视频与电话面试，集中查看候选人进度和评分依据。</p>
      </div>
    </section>
    <section class="login-content">
      <form class="login-form" @submit.prevent="login">
        <h2>登录管理后台</h2>
        <p>使用企业账号管理岗位与候选人面试。</p>
        <label
          >用户名<input v-model="username" autocomplete="username" placeholder="请输入用户名" required
        /></label>
        <label
          >密码<input
            v-model="password"
            type="password"
            autocomplete="current-password"
            placeholder="请输入密码"
            required
        /></label>
        <p v-if="error" class="error" role="alert">{{ error }}</p>
        <button class="primary" :disabled="busy">{{ busy ? '登录中…' : '登录' }}</button>
        <button v-if="demo" type="button" class="secondary" :disabled="busy" @click="demoLogin">
          用演示账号登录
        </button>
      </form>
    </section>
  </div>
  <div v-else class="shell">
    <aside class="sidebar">
      <div class="brand">
        <span class="mark">橙</span>
        <div><strong>橙子 AI 面试</strong><small>管理后台</small></div>
      </div>
      <nav aria-label="管理后台">
        <button :class="{ current: tab === 'jobs' }" @click="navigate('jobs')">
          <span aria-hidden="true">▤</span> 岗位管理</button
        ><button :class="{ current: tab === 'reports' }" @click="navigate('reports')">
          <span aria-hidden="true">◷</span> 面试记录
        </button>
      </nav>
      <button class="logout" @click="logout">退出登录</button>
    </aside>
    <main class="content">
      <div v-if="demo" class="topbar"><span class="dot"></span>演示环境</div>
      <p v-if="error" class="error banner" role="alert">{{ error }}</p>
      <JobEditor
        v-if="tab === 'jobs' && editor"
        :job="editor"
        :busy="busy"
        @save="save()"
        @publish="save(true)"
        @close="closeEditor"
      />
      <template v-else-if="tab === 'jobs'">
        <header class="section-title">
          <div>
            <h1>岗位管理</h1>
            <p>配置面试环节、题目和评分规则，发布后即可发邀请。</p>
          </div>
          <button class="primary" @click="edit()">新建岗位</button>
        </header>
        <div class="metrics">
          <div>
            <span>全部岗位</span><strong>{{ jobs.length }}</strong>
          </div>
          <div>
            <span>已发布岗位</span><strong>{{ selectedJobs.length }}</strong>
          </div>
          <div>
            <span>面试邀请</span><strong>{{ reports.length }}</strong>
          </div>
        </div>
        <section class="panel table-panel">
          <div v-if="!jobs.length" class="empty">
            <strong>暂无岗位</strong>
            <p>新建岗位后，配置需要的面试环节。</p>
          </div>
          <table v-else>
            <thead>
              <tr>
                <th>岗位</th>
                <th>面试流程</th>
                <th>发布版本</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="job in jobs" :key="job.id">
                <td>
                  <strong>{{ job.title }}</strong>
                </td>
                <td>
                  <div v-for="(stage, i) in job.stages" :key="i" class="flow-line">
                    <small>{{ i + 1 }}.</small>
                    {{
                      stage.channels
                        .map((channel) => channelNames[channel])
                        .join(stage.mode === 'any' ? ' / ' : ' + ') || '待配置'
                    }}
                    <small v-if="stage.mode === 'any' && stage.channels.length > 1">任选</small>
                  </div>
                </td>
                <td>
                  <span class="badge" :class="{ good: job.version }">{{
                    job.version ? '第 ' + job.version + ' 版' : '草稿'
                  }}</span>
                </td>
                <td>
                  <div class="actions">
                    <button class="text-button" @click="edit(job)">编辑</button
                    ><button class="secondary compact" :disabled="!job.version" @click="startInvite(job)">
                      发邀请
                    </button>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </section>
      </template>
      <Reports
        v-else
        :reports="reports"
        :active="active"
        :busy="busy"
        @select="selectReport"
        @reload="perform(load)"
        @renew="renew"
        @updated="updateReport"
      />
    </main>
  </div>
  <div v-if="inviting || inviteUrl" class="dialog-backdrop" @click.self="closeInvite">
    <section class="dialog panel" role="dialog" aria-modal="true" aria-labelledby="invite-title">
      <div class="panel-heading">
        <h2 id="invite-title">{{ inviteUrl ? '候选人邀请链接' : '邀请候选人' }}</h2>
        <button class="subtle" @click="closeInvite" aria-label="关闭">×</button>
      </div>
      <div v-if="inviteUrl" class="form-grid">
        <p class="wide">链接可被首次打开的候选人使用，请单独发送。</p>
        <label class="wide"
          >邀请链接<input :value="inviteUrl" readonly @focus="($event.target as HTMLInputElement).select()"
        /></label>
        <div class="actions wide">
          <button class="secondary" @click="copyInvite">复制链接</button
          ><a class="primary" :href="inviteUrl" target="_blank" rel="noopener noreferrer">打开候选人页</a>
        </div>
      </div>
      <form v-else class="form-grid" @submit.prevent="generateInvite">
        <p class="wide">{{ inviting?.title }} · 第 {{ inviting?.version }} 版</p>
        <label class="wide"
          >候选人姓名<input v-model="inviteName" maxlength="100" required autofocus
        /></label>
        <label v-if="inviting?.phoneTransport !== 'online' && inviting?.stages.some((stage) => stage.channels.includes('phone'))" class="wide"
          >候选人手机号<input
            v-model="invitePhone"
            type="tel"
            maxlength="11"
            placeholder="真实电话面试需填写"
        /></label>
        <button type="submit" class="primary wide" :disabled="busy">生成邀请链接</button>
      </form>
      <p v-if="dialogError" class="error" role="alert">{{ dialogError }}</p>
    </section>
  </div>
</template>
