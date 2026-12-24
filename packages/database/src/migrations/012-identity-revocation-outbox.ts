import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable("users")
    .addColumn("authorization_version", "bigint", (column) => column.notNull().defaultTo(0))
    .execute();

  await db.schema
    .createTable("identity_revocation_outbox")
    .addColumn("id", "bigserial", (column) => column.primaryKey())
    .addColumn("event_id", "uuid", (column) => column.notNull().unique())
    .addColumn("event_type", "text", (column) =>
      column.notNull().check(sql`event_type in ('USER_REVOKED', 'USER_SESSIONS_REVOKED')`),
    )
    .addColumn("user_id", "uuid", (column) =>
      column.notNull().references("users.id").onDelete("cascade"),
    )
    .addColumn("device_id", "text")
    .addColumn("session_id", "uuid")
    .addColumn("token_family_id", "uuid")
    .addColumn("token_family_ids", "jsonb", (column) =>
      column.notNull().defaultTo(sql`'[]'::jsonb`),
    )
    .addColumn("authorization_version", "bigint", (column) => column.notNull())
    .addColumn("occurred_at", "timestamptz", (column) => column.notNull())
    .addColumn("created_at", "timestamptz", (column) => column.notNull().defaultTo(sql`now()`))
    .execute();

  await db.schema
    .createIndex("identity_revocation_outbox_created_at_idx")
    .on("identity_revocation_outbox")
    .column("created_at")
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("identity_revocation_outbox").execute();
  await db.schema.alterTable("users").dropColumn("authorization_version").execute();
}
