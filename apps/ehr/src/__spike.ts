import { Kysely, PostgresDialect, sql } from 'kysely'
import { Pool } from 'pg'
import * as amqp from 'amqplib'

interface Database {
  readonly 'ehr.prescriptions': {
    id: string
    patient_id: string
    status: string
  }
}

export async function spike(pool: Pool): Promise<readonly string[]> {
  const db = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) })
  const rows = await db
    .selectFrom('ehr.prescriptions')
    .select(['id', 'status'])
    .where('patient_id', '=', 'PAT-0001')
    .orderBy('id')
    .execute()
  await sql`select 1`.execute(db)
  return rows.map((row) => `${row.id}:${row.status}`)
}

export async function spikeAmqp(url: string): Promise<void> {
  const connection = await amqp.connect(url)
  const channel = await connection.createConfirmChannel()
  await channel.assertExchange('hospital.events', 'topic', { durable: true })
  channel.publish('hospital.events', 'a.b', Buffer.from('x'), { persistent: true })
  await channel.waitForConfirms()
  await channel.close()
  await connection.close()
}
