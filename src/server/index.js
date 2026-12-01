import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { openDatabase } from './db.js';
import { createApp } from './app.js';
import { BackgroundScheduler } from './scheduler.js';

export async function startServer({
  port = Number(process.env.PORT ?? 3000),
  host = process.env.HOST ?? (process.env.NODE_ENV === 'production' ? '0.0.0.0' : '127.0.0.1'),
} = {}) {
  const database = await openDatabase();
  const scheduler = new BackgroundScheduler({ database });
  const server = createServer(createApp({ database, scheduler }));
  scheduler.start();

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, resolve);
    });
  } catch (error) {
    await scheduler.stop();
    database.close();
    throw error;
  }

  return {
    server,
    scheduler,
    database,
    close: async () => {
      await scheduler.stop();
      await new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
      database.close();
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startServer().then(({ server }) => {
    const address = server.address();
    console.log(`Fantacalcio Intelligence in ascolto su ${typeof address === 'object' ? address.port : address}.`);
  }).catch((error) => {
    console.error('Avvio del backend non riuscito:', error);
    process.exitCode = 1;
  });
}
