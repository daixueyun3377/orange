import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { UnauthorizedException } from '@nestjs/common'

export const secret = () => randomBytes(32).toString('base64url')
export const hash = (value: string) => createHash('sha256').update(value).digest('hex')
export function same(left: string, right: string) {
  return timingSafeEqual(Buffer.from(hash(left)), Buffer.from(hash(right)))
}
export function token(value?: string) {
  const matched = value?.match(/^Bearer ([A-Za-z0-9_-]{40,60})$/)
  if (!matched) throw new UnauthorizedException('请重新登录或打开有效的面试邀请')
  return hash(matched[1])
}
export const hour = 3_600_000
export const demo = process.env.ORANGE_DEMO !== 'false' && process.env.NODE_ENV !== 'production'
export function adminAccounts(): { tenant: string; username: string; password: string }[] {
  if (process.env.ORANGE_ADMINS) {
    const accounts = JSON.parse(process.env.ORANGE_ADMINS) as ReturnType<typeof adminAccounts>
    if (
      !Array.isArray(accounts) ||
      !accounts.length ||
      accounts.some(
        (account) =>
          !account.tenant ||
          !account.username ||
          account.password?.length < 12 ||
          typeof account.password !== 'string',
      )
    ) {
      throw new Error('ORANGE_ADMINS 需配置企业、登录用户名和至少 12 位密码')
    }
    if (new Set(accounts.map((account) => account.username)).size !== accounts.length)
      throw new Error('后台用户名不能重复')
    return accounts
  }
  if (!demo) throw new Error('请先配置 ORANGE_ADMINS')
  return [{ tenant: 'orange-demo', username: 'admin', password: 'OrangeDemo123!' }]
}
