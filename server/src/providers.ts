import { createRequire } from 'node:module'
import { Config } from '@alicloud/openapi-client'
import {
  AIAgentConfig,
  AIAgentConfigLlmConfig,
  AIAgentConfigLlmConfigLlmHistory,
  GenerateAIAgentCallRequest,
  StopAIAgentInstanceRequest,
} from '@alicloud/ice20201109'
import { GetCallDialogContentRequest, LlmSmartCallRequest } from '@alicloud/aiccs20191015'
import { oralQuestions, type Job, type OralChannel, type Turn } from './domain.js'

const require = createRequire(import.meta.url)
const Ice = require('@alicloud/ice20201109').default as typeof import('@alicloud/ice20201109').default
const Aiccs = require('@alicloud/aiccs20191015').default as typeof import('@alicloud/aiccs20191015').default

function config(endpoint: string) {
  return new Config({
    endpoint,
    accessKeyId: process.env.ALIBABA_CLOUD_ACCESS_KEY_ID,
    accessKeySecret: process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET,
    securityToken: process.env.ALIBABA_CLOUD_SECURITY_TOKEN,
    connectTimeout: 5000,
    readTimeout: 15000,
  })
}
function interviewPrompt(job: Job, channel: OralChannel) {
  const questions = oralQuestions(job, channel).map((question, index) => ({
    sequence: index + 1,
    question: question.text,
    allowedFollowUp: question.followUp,
  }))
  return (
    '你是橙子 AI 面试官。开场说明 AI 身份和文本转写。按顺序每次只问一题，等候选人回答完整。' +
    '每题仅在给定范围内追问一次，有足够信息时进入下一题。候选人询问题意时可以解释题意。' +
    '如询问岗位或流程，根据已提供的答疑资料简短回答，信息不足请候选人向招聘人员核实，然后继续原题。' +
    '不透露评分规则或参考答案，不评价个人特征。全部答完后感谢候选人并提示结束。岗位资料：' +
    JSON.stringify({ questions, candidateFaq: job.candidateFaq })
  )
}
export const videoLive = () => Boolean(process.env.IMS_AGENT_ID)
export const phoneLive = () => Boolean(process.env.AICCS_APPLICATION_CODE && process.env.AICCS_CALLER_NUMBER)
export function verifyProviderConfig() {
  if (
    (videoLive() || phoneLive()) &&
    (!process.env.ALIBABA_CLOUD_ACCESS_KEY_ID || !process.env.ALIBABA_CLOUD_ACCESS_KEY_SECRET)
  ) {
    throw new Error('已配置阿里云服务，请同时填写阿里云访问凭证')
  }
  if (videoLive() && (!process.env.IMS_CALLBACK_SECRET || process.env.IMS_CALLBACK_SECRET.length < 24)) {
    throw new Error('启用视频服务需配置至少 24 位的 IMS_CALLBACK_SECRET')
  }
  if (phoneLive() && (!process.env.AICCS_CALLBACK_SECRET || process.env.AICCS_CALLBACK_SECRET.length < 24)) {
    throw new Error('启用电话服务需配置至少 24 位的 AICCS_CALLBACK_SECRET')
  }
}
export async function createVideo(job: Job, id: string, channel: OralChannel = 'video', turns: Turn[] = []) {
  const client = new Ice(config(process.env.IMS_ENDPOINT || 'ice.cn-hangzhou.aliyuncs.com'))
  const history = turns.slice(-10).map((turn) => new AIAgentConfigLlmConfigLlmHistory({
    role: turn.role === 'ai' ? 'assistant' : 'user', content: turn.text,
  }))
  const response = await client.generateAIAgentCall(
    new GenerateAIAgentCallRequest({
      AIAgentId: process.env.IMS_AGENT_ID,
      userId: id,
      expire: 3600,
      sessionId: id,
      agentConfig: new AIAgentConfig({
        llmConfig: new AIAgentConfigLlmConfig({
          llmSystemPrompt: interviewPrompt(job, channel) + (history.length
            ? ' 当前会话是从中断后继续。根据已有对话继续尚未答完的题，已完成的题不要重复。' : ''),
          llmHistory: history.length ? history : undefined,
          historySyncWithTTS: true,
        }),
      }),
    }),
  )
  const body = response.body
  if (!body?.instanceId || !body.token || !body.userId || !body.AIAgentUserId || !body.channelId) {
    throw new Error('阿里云未返回完整视频会话')
  }
  return {
    providerId: body.instanceId,
    rtcToken: body.token,
    rtcUserId: body.userId,
    rtcAgentId: body.AIAgentUserId,
    rtcChannel: body.channelId,
  }
}
export async function stopVideo(id: string) {
  const client = new Ice(config(process.env.IMS_ENDPOINT || 'ice.cn-hangzhou.aliyuncs.com'))
  await client.stopAIAgentInstance(new StopAIAgentInstanceRequest({ instanceId: id }))
}
export const recordingPhone = () => Boolean(process.env.AICCS_RECORDING_APPLICATION_CODE && process.env.AICCS_RECORDING_APPLICATION_CODE !== process.env.AICCS_APPLICATION_CODE)
export async function callPhone(job: Job, phone: string, reference: string, recording = false) {
  const client = new Aiccs(config(process.env.AICCS_ENDPOINT || 'aiccs.aliyuncs.com'))
  const response = await client.llmSmartCall(
    new LlmSmartCallRequest({
      applicationCode: recording ? process.env.AICCS_RECORDING_APPLICATION_CODE : process.env.AICCS_APPLICATION_CODE,
      callerNumber: process.env.AICCS_CALLER_NUMBER,
      calledNumber: phone,
      outId: reference,
      sessionTimeout: 900,
      customerLineCode: process.env.AICCS_LINE_CODE,
      promptParam: { interview_prompt: interviewPrompt(job, 'phone') + (recording ? ' 开场同时告知本次电话将录音并用于语音观察与人工复核。' : '') },
    }),
  )
  if (response.body?.code !== 'OK' || !response.body.callId) throw new Error('运营商未确认呼叫')
  return response.body.callId
}
export async function readPhoneTranscript(id: string, startedAt: number) {
  const client = new Aiccs(config(process.env.AICCS_ENDPOINT || 'aiccs.aliyuncs.com'))
  const callDate = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(startedAt)
  const response = await client.getCallDialogContent(
    new GetCallDialogContentRequest({ callId: id, callDate }),
  )
  const data = response.body?.data
  if (!data || data.callStatus !== 2 || !data.dialogContent) return []
  const messages = JSON.parse(data.dialogContent) as { role?: string; content?: string }[]
  return messages.flatMap((item, index): Turn[] => {
    if (
      typeof item.content !== 'string' ||
      !item.content.trim() ||
      !['assistant', 'user'].includes(item.role ?? '')
    )
      return []
    return [
      {
        id: id + ':' + index,
        role: item.role === 'user' ? 'candidate' : 'ai',
        text: item.content.slice(0, 4000),
        position: index,
      },
    ]
  })
}
