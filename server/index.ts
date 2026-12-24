import { createApp } from './app.js';
import { migrate } from './db/index.js';

const port = Number(process.env.PORT || 4381);
migrate()
  .then(() => createApp().listen(port, () => console.log(`Oliskey Lab is running on port ${port}.`)))
  .catch((e) => { console.error('Could not start:', e.message); process.exit(1); });
