import 'reflect-metadata'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { createApp } from './main.js'
import { Store } from './store.js'

test('素材上传、参考图鉴权、回调去重和保留期限', async (t) => {
  const mediaDir = await mkdtemp(join(tmpdir(), 'orange-media-test-'))
  process.env.MEDIA_DIR = mediaDir
  process.env.ORANGE_ADMINS = JSON.stringify([
    { tenant: 'media-test', username: 'media-admin', password: 'OrangeTesting123!' },
    { tenant: 'media-other', username: 'other-admin', password: 'OtherTesting123!' },
  ])
  const store = new Store(process.env.ORANGE_TEST_MYSQL_URL || '', ':memory:')
  const { app, orange } = await createApp(store)
  await app.listen(0, '127.0.0.1')
  t.after(async () => { await app.close(); await store.close(); await rm(mediaDir, { recursive: true, force: true }) })
  const base = 'http://127.0.0.1:' + (app.getHttpServer().address() as AddressInfo).port + '/api/'

  async function request(path: string, method = 'GET', payload?: unknown, token?: string) {
    const form = payload instanceof FormData
    return fetch(base + path, {
      method,
      headers: { ...(form ? {} : {'Content-Type':'application/json'}), ...(token ? {Authorization:'Bearer ' + token} : {}) },
      body: form ? payload : payload ? JSON.stringify(payload) : undefined,
    })
  }
  async function json(path: string, method = 'GET', payload?: unknown, token?: string) {
    const response = await request(path, method, payload, token)
    const data = await response.json()
    assert.ok(response.ok, JSON.stringify(data))
    return data
  }
  const admin = (await json('admin/login','POST',{username:'media-admin',password:'OrangeTesting123!'})).token
  const other = (await json('admin/login','POST',{username:'other-admin',password:'OtherTesting123!'})).token
  const bytes = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wAALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQAAPwA//9k=', 'base64')
  const photo = new Blob([bytes], {type:'image/jpeg'})
  const reference = new FormData()
  reference.append('file', photo, 'reference.jpg')
  const {referenceId} = await json('admin/media/references', 'POST', reference, admin)
  assert.equal((await request('admin/media/references/' + referenceId, 'GET', undefined, other)).status, 404)
  const {id} = await json('admin/jobs','POST', {
    title:'素材验收', stages:[{channels:['video','phone'],mode:'all'}], questionnaire:[],
    oral:[{id:'question',text:'回答',followUp:'',rubric:'清晰',points:5}],
    media:{phoneAnalysis:true,tasks:[
      {id:'photo',kind:'photo',instruction:'举手',referenceId},
      {id:'raised-hand',kind:'video_clip',questionId:'question',instruction:'举右手',poseCheck:{side:'right',holdMs:1000},actionPoints:10},
    ]},
  },admin)
  await json('admin/jobs/' + id + '/publish','POST',{},admin)
  const invitation = await json('admin/jobs/' + id + '/invitations','POST',{candidate:'素材候选人'},admin)
  const invite = new URLSearchParams(new URL(invitation.url).hash.slice(1)).get('invite')
  const candidate = (await json('candidate/session','POST',{invite})).token
  const snapshot = await json('candidate/assessment','GET',undefined,candidate)
  assert.equal(snapshot.mediaTasks[0].hasReference, true)
  assert.equal(snapshot.mediaTasks[0].referenceId, undefined)
  assert.equal((await request('candidate/media/references/photo','GET',undefined,candidate)).status, 200)
  const upload = new FormData()
  upload.append('file', photo, 'photo.jpg')
  upload.append('captureKey','photo-fixture')
  upload.append('taskKey','photo')
  upload.append('mode','manual')
  assert.equal((await request('candidate/media','POST',upload,candidate)).status, 400)
  upload.append('photoConsent','true')
  const result = await json('candidate/media','POST',upload,candidate)
  const repeated = await json('candidate/media','POST',upload,candidate)
  assert.equal(result.mediaId,repeated.mediaId)
  const legacy = await json('candidate/assessment','GET',undefined,candidate)
  assert.equal(legacy.states.video, 'pending')
  assert.equal(legacy.states.photo, 'pending')
  assert.deepEqual(legacy.available, ['video','phone'])
  const adminPath = 'admin/interviews/' + invitation.id + '/media'
  assert.equal((await request(adminPath,'GET',undefined,other)).status,404)
  const report = await json(adminPath,'GET',undefined,admin)
  assert.equal(report.items.length,1)
  assert.equal(report.items[0].status,'done')
  const original = await request(adminPath + '/' + result.mediaId,'GET',undefined,admin)
  assert.equal(original.headers.get('content-type'),'image/jpeg')
  assert.deepEqual(Buffer.from(await original.arrayBuffer()),bytes)

  const clip = new FormData()
  clip.append('file',new Blob([Buffer.from('0000ftyp1234')],{type:'video/mp4'}),'clip.mp4')
  clip.append('captureKey','pose-fixture')
  clip.append('taskKey','raised-hand')
  clip.append('mode','manual')
  clip.append('durationMs','3000')
  clip.append('poseEvidence',JSON.stringify({atMs:100,heldMs:1600,visibleMs:2800}))
  assert.equal((await request('candidate/media','POST',clip,candidate)).status,409)
  await json('candidate/video/start','POST',{consent:true,mediaConsent:true},candidate)
  const pose = await json('candidate/media','POST',clip,candidate)
  assert.equal(pose.status,'done')
  const scored = await json(adminPath,'GET',undefined,admin)
  assert.equal(scored.tasks[1].question,'回答')
  assert.deepEqual(scored.items.find((item:{id:string})=>item.id===pose.mediaId).analysis.actionScore,
    {max:10,score:10,atMs:100,source:'device'})
  const reviewPath = adminPath + '/' + pose.mediaId + '/review'
  assert.equal((await request(reviewPath,'PUT',{action:9,note:'已查看录像'},other)).status,404)
  assert.equal((await request(reviewPath,'PUT',{action:11,note:'超过满分'},admin)).status,400)
  const reviewed = await json(reviewPath,'PUT',{action:9,note:'已查看录像'},admin)
  assert.equal(reviewed.items.find((item:{id:string})=>item.id===pose.mediaId).analysis.review.action,9)

  const videoOnlyInvite = await json('admin/jobs/' + id + '/invitations','POST',{candidate:'先完成视频'},admin)
  const videoOnlyCode = new URLSearchParams(new URL(videoOnlyInvite.url).hash.slice(1)).get('invite')
  const videoFirst = (await json('candidate/session','POST',{invite:videoOnlyCode})).token
  await json('candidate/video/start','POST',{consent:true},videoFirst)
  const finished = await json('candidate/video/finish','POST',{answers:{question:'清晰的回答'}},videoFirst)
  assert.equal(finished.states.video,'submitted')
  assert.deepEqual(finished.savedMediaTaskIds,[])
  await json('candidate/media','POST',upload,videoFirst)
  assert.deepEqual((await json('candidate/assessment','GET',undefined,videoFirst)).savedMediaTaskIds,['photo'])

  const withoutVideo = await json('admin/jobs','POST',{
    title:'问卷加拍照', description:'测试无视频岗位',
    stages:[{channels:['questionnaire'],mode:'all'}], oral:[],
    questionnaire:[{id:'answer',text:'请介绍自己',type:'text',rubric:'清楚',points:5}],
    media:{tasks:[{id:'photo',kind:'photo',instruction:'举手',referenceId}]},
  },admin)
  await json('admin/jobs/' + withoutVideo.id + '/publish','POST',{},admin)

  const stagedJob = {
    title:'拍照环节验收', questionnaire:[],
    oral:[{id:'question',text:'回答',followUp:'',rubric:'清晰',points:5}],
    media:{tasks:[
      {id:'photo',kind:'photo',instruction:'举手',referenceId},
      {id:'second-photo',kind:'photo',instruction:'站直'},
    ]},
  }
  const missingPhoto = await json('admin/jobs','POST',{...stagedJob,stages:[{channels:['photo'],mode:'all'}],media:{tasks:[]}},admin)
  assert.equal((await request('admin/jobs/' + missingPhoto.id + '/publish','POST',{},admin)).status,400)
  async function stagedCandidate(stages: { channels: string[]; mode: 'any' | 'all' }[]) {
    const job = await json('admin/jobs','POST',{...stagedJob,stages},admin)
    await json('admin/jobs/' + job.id + '/publish','POST',{},admin)
    const invitation = await json('admin/jobs/' + job.id + '/invitations','POST',{candidate:'拍照环节'},admin)
    const code = new URLSearchParams(new URL(invitation.url).hash.slice(1)).get('invite')
    return { id: invitation.id, token: (await json('candidate/session','POST',{invite:code})).token }
  }
  const secondPhoto = new FormData()
  secondPhoto.append('file',photo,'photo.jpg')
  secondPhoto.append('captureKey','second-photo-fixture')
  secondPhoto.append('taskKey','second-photo')
  secondPhoto.append('mode','manual')
  secondPhoto.append('photoConsent','true')

  const both = await stagedCandidate([{channels:['video','photo'],mode:'all'}])
  await json('candidate/video/start','POST',{consent:true},both.token)
  const beforePhotos = await json('candidate/video/finish','POST',{answers:{question:'已回答'}},both.token)
  assert.equal(beforePhotos.states.video,'submitted')
  assert.deepEqual(beforePhotos.available,['photo'])
  assert.equal(beforePhotos.done,false)
  await json('candidate/media','POST',upload,both.token)
  const partial = await json('candidate/assessment','GET',undefined,both.token)
  assert.equal(partial.states.photo,'in_progress')
  assert.equal(partial.done,false)
  await json('candidate/media','POST',secondPhoto,both.token)
  const completed = await json('candidate/assessment','GET',undefined,both.token)
  assert.equal(completed.states.photo,'completed')
  assert.equal(completed.done,true)
  assert.equal((await json('admin/interviews/' + both.id,'GET',undefined,admin)).steps.photo.status,'completed')

  const either = await stagedCandidate([{channels:['photo','video'],mode:'any'}])
  await json('candidate/media','POST',upload,either.token)
  assert.equal((await request('candidate/video/start','POST',{consent:true},either.token)).status,409)
  await json('candidate/media','POST',secondPhoto,either.token)
  const photoOnly = await json('candidate/assessment','GET',undefined,either.token)
  assert.equal(photoOnly.done,true)
  assert.equal(photoOnly.states.video,'pending')

  const chooseVideo = await stagedCandidate([{channels:['photo','video'],mode:'any'}])
  await json('candidate/video/start','POST',{consent:true},chooseVideo.token)
  assert.equal((await request('candidate/media','POST',upload,chooseVideo.token)).status,409)
  const videoOnly = await json('candidate/video/finish','POST',{answers:{question:'已回答'}},chooseVideo.token)
  assert.equal(videoOnly.done,true)
  assert.equal(videoOnly.states.photo,'pending')

  const ordered = await stagedCandidate([{channels:['video'],mode:'all'},{channels:['photo'],mode:'all'}])
  assert.equal((await request('candidate/media','POST',upload,ordered.token)).status,409)
  assert.deepEqual((await json('candidate/assessment','GET',undefined,ordered.token)).savedMediaTaskIds,[])

  await json('candidate/phone/schedule','POST',{phone:'13800138000',consent:true,mediaConsent:true,immediate:true},candidate)
  await orange.tick()
  const stored = (await store.rows<{phone_ref:string}>('SELECT phone_ref FROM interviews WHERE id = ?',invitation.id))[0]
  process.env.AICCS_CALLBACK_SECRET = 'local-test-record-callback-secret'
  const callback = 'callbacks/aiccs/' + process.env.AICCS_CALLBACK_SECRET
  const payload = [{call_id:'fixture-call',out_id:stored.phone_ref,duration:10,record_file:'https://unapproved.example/demo.wav'}]
  await json(callback,'POST',payload)
  await json(callback,'POST',payload)
  const recorded = await json(adminPath,'GET',undefined,admin)
  assert.equal(recorded.items.filter((item:{kind:string})=>item.kind==='phone_audio').length,1)
  assert.equal(recorded.items.find((item:{kind:string})=>item.kind==='phone_audio').status,'review')
  assert.equal((await json('candidate/assessment','GET',undefined,candidate)).states.phone,'calling')

  await t.test('在线语音可只提交录音，原声留档后逐题人工评分', async () => {
    const {id: jobId} = await json('admin/jobs','POST',{
      title:'在线语音直存', stages:[{channels:['phone'],mode:'all'}], questionnaire:[], phoneTransport:'online',
      oral:[{id:'voice',text:'请回答',followUp:'',rubric:'清楚',points:10}],
    },admin)
    await json('admin/jobs/'+jobId+'/publish','POST',{},admin)
    const invitation = await json('admin/jobs/'+jobId+'/invitations','POST',{candidate:'语音录音验收'},admin)
    const code = new URLSearchParams(new URL(invitation.url).hash.slice(1)).get('invite')
    const auth = (await json('candidate/session','POST',{invite:code})).token
    const audioPath = join(mediaDir,'fixture.m4a')
    await promisify(execFile)(process.env.FFMPEG_PATH || 'ffmpeg',[
      '-v','error','-f','lavfi','-i','sine=frequency=440:duration=0.5','-c:a','aac',audioPath,
    ])
    const audio = await readFile(audioPath)
    const recording = new FormData()
    recording.append('file',new Blob([audio],{type:'audio/mp4'}),'fixture.m4a')
    recording.append('captureKey','online-recording')
    recording.append('durationMs','500')
    const route = 'candidate/phone/recording'
    assert.equal((await request(route,'POST',recording)).status,401)
    assert.equal((await request(route,'POST',recording,auth)).status,409)
    await json('candidate/phone/start','POST',{consent:true},auth)
    assert.equal((await request(route,'POST',recording,auth)).status,409)
    await json('candidate/phone/start','POST',{consent:true,voiceConsent:true},auth)
    const finish = 'candidate/phone/finish'
    assert.equal((await request(finish,'POST',{answerMode:'recording'},auth)).status,409)
    const stored = await json(route,'POST',recording,auth)
    assert.equal(stored.status,'done')
    const inProgress = await json('candidate/assessment','GET',undefined,auth)
    assert.equal(inProgress.states.phone,'in_progress')
    assert.equal(inProgress.voiceRecordingSaved,true)
    const response = await json(finish,'POST',{answerMode:'recording'},auth)
    assert.equal(response.done,true)
    assert.equal(response.states.phone,'review')
    assert.equal((await json(route,'POST',recording,auth)).mediaId,stored.mediaId)
    const result = await json('admin/interviews/'+invitation.id,'GET',undefined,admin)
    assert.equal(result.steps.phone.answers,undefined)
    assert.equal(result.steps.phone.turns?.length ?? 0,0)
    assert.deepEqual(result.steps.phone.scores.map(({questionId,score,max}: {questionId:string;score:number | null;max:number}) =>
      ({questionId,score,max})),[{questionId:'voice',score:null,max:10}])
    const reviewed = await json('admin/interviews/'+invitation.id+'/phone/review','POST',
      {scores:{voice:8},note:'已听取原声'},admin)
    assert.equal(reviewed.steps.phone.total,8)

    const videoPath = join(mediaDir,'not-a-recording.mp4')
    await promisify(execFile)(process.env.FFMPEG_PATH || 'ffmpeg',[
      '-v','error','-f','lavfi','-i','color=s=16x16:d=0.1','-c:v','libx264',videoPath,
    ])
    const wrongFile = new FormData()
    wrongFile.append('file',new Blob([await readFile(videoPath)],{type:'audio/mp4'}),'fake.m4a')
    wrongFile.append('captureKey','not-a-recording')
    wrongFile.append('durationMs','500')
    assert.equal((await request(route,'POST',wrongFile,auth)).status,400)

    const reportPath = 'admin/interviews/'+invitation.id+'/media'
    const media = await json(reportPath,'GET',undefined,admin)
    assert.deepEqual(media.items.map(({kind,playable}: {kind:string;playable:boolean})=>({kind,playable})),
      [{kind:'online_audio',playable:true}])
    assert.equal((await request(reportPath+'/'+stored.mediaId,'GET',undefined,other)).status,404)
    const download = await request(reportPath+'/'+stored.mediaId,'GET',undefined,admin)
    assert.equal(download.headers.get('content-type'),'audio/mp4')
    assert.deepEqual(Buffer.from(await download.arrayBuffer()),audio)
  })

  await store.run('UPDATE interview_media SET expires_at = ? WHERE id = ?', 0, result.mediaId)
  await orange.media.tick()
  assert.equal((await request(adminPath + '/' + result.mediaId,'GET',undefined,admin)).status,404)
  assert.equal((await json(adminPath,'GET',undefined,admin)).items.find((item:{id:string})=>item.id===result.mediaId).status,'expired')
})
