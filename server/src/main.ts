import 'reflect-metadata'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import express from 'express'
import { Module } from '@nestjs/common'
import { NestFactory } from '@nestjs/core'
import { Api } from './http.js'
import { verifyProviderConfig } from './providers.js'
import { Orange } from './service.js'
import { Store } from './store.js'

export async function createApp(db = new Store()) {
  verifyProviderConfig()
  await db.migrate()
  const orange = new Orange(db)
  await orange.seed()

  @Module({ controllers: [Api], providers: [{ provide: Orange, useValue: orange }] })
  class AppModule {}

  const app = await NestFactory.create(AppModule, { logger: ['error', 'warn'], bodyParser: false })
  app.use(express.json({ limit: '1mb' }))
  app.use((_request: express.Request, response: express.Response, next: express.NextFunction) => {
    response.setHeader('Referrer-Policy', 'no-referrer')
    response.setHeader('X-Content-Type-Options', 'nosniff')
    if (_request.path.startsWith('/api')) response.setHeader('Cache-Control', 'no-store')
    next()
  })
  const web = resolve('dist/web')
  if (existsSync(web)) app.use(express.static(web, { maxAge: 0 }))
  return { app, orange, db }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { app, orange, db } = await createApp()
  const port = Number(process.env.PORT || 4100)
  await app.listen(port, process.env.BIND_HOST || '127.0.0.1')
  console.log('橙子后台已启动 http://localhost:' + port)
  const timer = setInterval(() => void orange.tick().catch(() => console.warn('面试任务轮询失败')), 1500)
  const mediaTimer = setInterval(() => void orange.media.tick().catch(() => console.warn('素材任务轮询失败')), 2500)
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, async () => {
      clearInterval(timer)
      clearInterval(mediaTimer)
      await app.close()
      await db.close()
    })
  }
}
