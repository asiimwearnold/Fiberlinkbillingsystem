import { createPgDb } from './db.js';
import { migrate } from './migrate.js';

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('Set DATABASE_URL first, for example postgres://user:pass@localhost:5432/billing');
  process.exit(1);
}
const db = createPgDb(url);
migrate(db)
  .then((applied) => {
    console.log(applied.length ? `Applied: ${applied.join(', ')}` : 'Database is up to date.');
    return db.close();
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
