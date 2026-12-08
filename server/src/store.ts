import { mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import mysql, { type Pool, type PoolConnection, type ResultSetHeader } from 'mysql2/promise'

type Value = string | number | null
export interface Query {
  rows<T>(sql: string, ...args: Value[]): Promise<T[]>
  run(sql: string, ...args: Value[]): Promise<number>
}

export class Store implements Query {
  private sqlite?: DatabaseSync
  private pool?: Pool
  private tail = Promise.resolve()

  constructor(url = process.env.MYSQL_URL, file = process.env.SQLITE_FILE || 'data/orange.sqlite') {
    if (url) {
      const caFile = process.env.MYSQL_SSL_CA_FILE
      const keyFile = process.env.MYSQL_SERVER_PUBLIC_KEY_FILE
      this.pool = mysql.createPool({
        uri: url,
        charset: 'utf8mb4',
        timezone: 'Z',
        ...(caFile
          ? { ssl: { ca: readFileSync(caFile, 'utf8'), rejectUnauthorized: true, verifyIdentity: true } }
          : {}),
        ...(keyFile ? { serverPublicKey: readFileSync(keyFile) } : {}),
      })
    } else {
      if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true })
      this.sqlite = new DatabaseSync(file)
      this.sqlite.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;')
    }
  }

  async migrate() {
    const directory = new URL('../db/migrations/', import.meta.url)
    for (const file of readdirSync(directory).filter((name) => name.endsWith('.sql')).sort()) {
      const sql = readFileSync(new URL(file, directory), 'utf8')
      for (const statement of sql.split(';').map((part) => part.trim()).filter(Boolean)) {
        await this.run(statement)
      }
    }
  }

  private query(connection?: PoolConnection): Query {
    const mysqlConnection = connection ?? this.pool
    if (mysqlConnection) {
      return {
        rows: async <T>(sql: string, ...args: Value[]) =>
          (await mysqlConnection.execute(sql, args))[0] as T[],
        run: async (sql, ...args) =>
          ((await mysqlConnection.execute(sql, args))[0] as ResultSetHeader).affectedRows,
      }
    }
    const db = this.sqlite!
    return {
      rows: async <T>(sql: string, ...args: Value[]) => db.prepare(sql).all(...args) as T[],
      run: async (sql, ...args) => Number(db.prepare(sql).run(...args).changes),
    }
  }

  private async exclusive<T>(operation: () => Promise<T>) {
    const previous = this.tail
    let release!: () => void
    this.tail = new Promise<void>((resolve) => {
      release = resolve
    })
    await previous
    try {
      return await operation()
    } finally {
      release()
    }
  }

  rows<T>(sql: string, ...args: Value[]) {
    return this.pool
      ? this.query().rows<T>(sql, ...args)
      : this.exclusive(() => this.query().rows<T>(sql, ...args))
  }

  run(sql: string, ...args: Value[]) {
    return this.pool ? this.query().run(sql, ...args) : this.exclusive(() => this.query().run(sql, ...args))
  }

  async transaction<T>(operation: (query: Query) => Promise<T>) {
    if (this.pool) {
      const connection = await this.pool.getConnection()
      try {
        await connection.beginTransaction()
        const result = await operation(this.query(connection))
        await connection.commit()
        return result
      } catch (error) {
        await connection.rollback()
        throw error
      } finally {
        connection.release()
      }
    }
    return this.exclusive(async () => {
      const db = this.sqlite!
      db.exec('BEGIN IMMEDIATE')
      try {
        const result = await operation(this.query())
        db.exec('COMMIT')
        return result
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    })
  }

  async close() {
    if (this.pool) await this.pool.end()
    this.sqlite?.close()
  }
}
