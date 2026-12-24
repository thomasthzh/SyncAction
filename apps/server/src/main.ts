import {
  createDatabase,
  createDatabaseNotificationListener,
  migrateToLatest,
} from "@syncaction/database";
import {
  AccountService,
  createAccessTokenCodec,
  parseSessionRevocationPayload,
  SESSION_REVOCATION_PG_CHANNEL,
  SessionRevocationEventBus,
} from "@syncaction/identity";
import { NotificationService, RoomProductEventBus, RoomService } from "@syncaction/rooms";
import { RoomSequencer } from "@syncaction/sync";
import { buildPublicApp } from "./app.js";
import { parsePublicServerConfig } from "./config.js";

const config = parsePublicServerConfig(process.env);
const db = createDatabase(config.databaseUrl);
let revocationListener: ReturnType<typeof createDatabaseNotificationListener> | undefined;

try {
  await migrateToLatest(db);
  const revocationEvents = new SessionRevocationEventBus();
  const accounts = new AccountService({
    db,
    accessTokens: createAccessTokenCodec({
      issuer: config.accessTokenIssuer,
      audience: config.accessTokenAudience,
      secret: config.accessTokenSecret,
    }),
    revocationEvents,
  });
  const productEvents = new RoomProductEventBus();
  const notifications = new NotificationService({
    db,
    events: productEvents,
  });
  const rooms = new RoomService({
    db,
    notifications,
    events: productEvents,
  });
  const sequencer = new RoomSequencer({ db });
  const app = await buildPublicApp({
    db,
    accounts,
    rooms,
    productEvents,
    revocationEvents,
    notifications,
    sequencer,
    annotationHmacKey: config.annotationHmacKey,
  });
  revocationListener = createDatabaseNotificationListener({
    connectionString: config.databaseUrl,
    channel: SESSION_REVOCATION_PG_CHANNEL,
    onNotification: (payload) => {
      const event = parseSessionRevocationPayload(payload);
      if (event !== null) {
        revocationEvents.publish(event);
      }
    },
    onError: (cause) => {
      app.log.warn({ cause }, "PostgreSQL session revocation listener error");
    },
  });
  await revocationListener.start();
  let shuttingDown = false;
  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    app.log.info({ signal }, "Stopping public service");
    await revocationListener?.close();
    await app.close();
    await db.destroy();
  };
  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  await app.listen({ host: config.host, port: config.port });
} catch (cause) {
  await revocationListener?.close();
  await db.destroy();
  throw cause;
}
