// Keep the local API startup command portable across Windows, macOS, and Linux.
// The frontend is started separately by the workspace `dev` script and proxies
// `/api` calls here, so this process should only serve the API.
process.env.PORT ||= '5000';
process.env.STANDALONE_API ||= 'true';

await import('./server.js');
