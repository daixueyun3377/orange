import { Body, Controller, Get, Headers, HttpCode, Inject, Param, Post, Put, Req, Res, UploadedFile, UseInterceptors } from '@nestjs/common'
import type { Request, Response } from 'express'
import { FileInterceptor } from '@nestjs/platform-express'
import { mediaLimit, photoLimit, voiceRecordingLimit, type Upload } from './media.js'
import { demo } from './security.js'
import { Orange } from './service.js'

@Controller('api')
export class Api {
  constructor(@Inject(Orange) private readonly orange: Orange) {}

  @Post('admin/media/references')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: photoLimit, files: 1, fields: 0 } }))
  async uploadReference(@Headers('authorization') auth: string | undefined, @UploadedFile() file?: Upload) {
    const admin = await this.orange.admin(auth)
    return this.orange.media.uploadReference(admin.tenant, file)
  }

  @Get('admin/media/references/:id')
  async reference(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Res() response: Response) {
    const admin = await this.orange.admin(auth)
    const asset = await this.orange.media.reference(admin.tenant, id)
    response.type(asset.mime).send(asset.bytes)
  }

  @Get('admin/interviews/:id/media')
  async reportMedia(@Headers('authorization') auth: string | undefined, @Param('id') id: string) {
    return this.orange.reportMedia(await this.orange.admin(auth), id)
  }

  @Get('admin/interviews/:id/media/:mediaId')
  async reportMediaFile(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Param('mediaId') mediaId: string, @Res() response: Response) {
    const asset = await this.orange.reportMediaFile(await this.orange.admin(auth), id, mediaId)
    response.type(asset.mime).send(asset.bytes)
  }

  @Put('admin/interviews/:id/media/:mediaId/review')
  async reviewMedia(@Headers('authorization') auth: string | undefined, @Param('id') id: string,
    @Param('mediaId') mediaId: string, @Body() body: unknown) {
    return this.orange.reviewMedia(await this.orange.admin(auth), id, mediaId, body)
  }

  @Get('candidate/media/references/:id')
  async candidateReference(@Headers('authorization') auth: string | undefined, @Param('id') id: string, @Res() response: Response) {
    const asset = await this.orange.candidateReference(auth, id)
    response.type(asset.mime).send(asset.bytes)
  }

  @Post('candidate/media')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: mediaLimit, files: 1, fields: 5, fieldSize: 200 } }))
  candidateMedia(@Headers('authorization') auth: string | undefined, @Body() body: unknown, @UploadedFile() file?: Upload) {
    return this.orange.candidateMedia(auth, body, file)
  }

  @Get('health') health() {
    return { ready: true, demo }
  }

  @Post('admin/login')
  @HttpCode(200)
  login(@Body() body: unknown, @Req() request: Request) {
    return this.orange.login(body, request.ip || 'local')
  }

  @Post('admin/logout')
  @HttpCode(200)
  logout(@Headers('authorization') auth?: string) {
    return this.orange.logout(auth)
  }

  @Get('admin/jobs')
  async jobs(@Headers('authorization') auth?: string) {
    return this.orange.jobs(await this.orange.admin(auth))
  }

  @Post('admin/jobs')
  async create(@Body() body: unknown, @Headers('authorization') auth?: string) {
    return this.orange.saveJob(await this.orange.admin(auth), body)
  }

  @Put('admin/jobs/:id')
  async save(@Param('id') id: string, @Body() body: unknown, @Headers('authorization') auth?: string) {
    return this.orange.saveJob(await this.orange.admin(auth), body, id)
  }

  @Post('admin/jobs/:id/publish')
  async publish(@Param('id') id: string, @Headers('authorization') auth?: string) {
    return this.orange.publish(await this.orange.admin(auth), id)
  }

  @Post('admin/jobs/:id/invitations')
  async invite(@Param('id') id: string, @Body() body: unknown, @Headers('authorization') auth?: string) {
    return this.orange.invite(await this.orange.admin(auth), id, body)
  }

  @Post('admin/interviews/:id/invitation')
  async renew(@Param('id') id: string, @Headers('authorization') auth?: string) {
    return this.orange.renew(await this.orange.admin(auth), id)
  }

  @Get('admin/interviews')
  async reports(@Headers('authorization') auth?: string) {
    return this.orange.reports(await this.orange.admin(auth))
  }

  @Get('admin/interviews/:id')
  async report(@Param('id') id: string, @Headers('authorization') auth?: string) {
    return this.orange.getReport(await this.orange.admin(auth), id)
  }

  @Post('admin/interviews/:id/:channel/review')
  async review(
    @Param('id') id: string,
    @Param('channel') channel: string,
    @Body() body: unknown,
    @Headers('authorization') auth?: string,
  ) {
    return this.orange.review(await this.orange.admin(auth), id, channel, body)
  }

  @Post('candidate/session')
  @HttpCode(200)
  redeem(@Body() body: unknown) {
    return this.orange.redeem(body)
  }

  @Get('candidate/assessment')
  assessment(@Headers('authorization') auth?: string) {
    return this.orange.snapshot(auth)
  }

  @Post('candidate/questionnaire')
  @HttpCode(200)
  submit(@Body() body: unknown, @Headers('authorization') auth?: string) {
    return this.orange.submitQuestionnaire(auth, body)
  }

  @Post('candidate/video/start')
  @HttpCode(200)
  video(@Body() body: unknown, @Headers('authorization') auth?: string) {
    return this.orange.startCall(auth, body, 'video')
  }

  @Post('candidate/video/finish')
  @HttpCode(200)
  finish(@Body() body: unknown, @Headers('authorization') auth?: string) {
    return this.orange.finishCall(auth, body, 'video')
  }

  @Post('candidate/phone/start')
  @HttpCode(200)
  startOnlinePhone(@Body() body: unknown, @Headers('authorization') auth?: string) {
    return this.orange.startCall(auth, body, 'phone')
  }

  @Post('candidate/phone/recording')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: voiceRecordingLimit, files: 1, fields: 2, fieldSize: 100 } }))
  candidateVoiceRecording(@Headers('authorization') auth: string | undefined, @Body() body: unknown, @UploadedFile() file?: Upload) {
    return this.orange.candidateVoiceRecording(auth, body, file)
  }

  @Post('candidate/phone/finish')
  @HttpCode(200)
  finishOnlinePhone(@Body() body: unknown, @Headers('authorization') auth?: string) {
    return this.orange.finishCall(auth, body, 'phone')
  }

  @Post('candidate/phone/schedule')
  @HttpCode(200)
  phone(@Body() body: unknown, @Headers('authorization') auth?: string) {
    return this.orange.schedulePhone(auth, body)
  }

  @Post('candidate/phone/simulate')
  @HttpCode(200)
  simulate(@Body() body: unknown, @Headers('authorization') auth?: string) {
    return this.orange.simulatePhone(auth, body)
  }

  @Post('callbacks/ims')
  @HttpCode(200)
  videoEvent(@Headers('authorization') key: string | undefined, @Body() body: unknown) {
    return this.orange.videoEvent((key ?? '').replace(/^Bearer /i, ''), body)
  }

  @Post('callbacks/aiccs/:key')
  @HttpCode(200)
  phoneEvent(@Param('key') key: string, @Body() body: unknown) {
    return this.orange.phoneEvent(key, body)
  }
}
