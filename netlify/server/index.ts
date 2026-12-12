import { startServer } from '../../dist/server.js';

await startServer({ serveWeb: false, runMaintenanceLoop: false });
