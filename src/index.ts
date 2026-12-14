import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { requestFactory } from './server.js';
import { logger } from './utils/logger.js';

// stdio always uses the environment key (UNIFI_API_KEY); there is no gateway.
const handle = serveStdio(requestFactory('env'), {
  onerror: (error) => logger.error('MCP stdio error', { error: error.message }),
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    void handle.close().finally(() => process.exit(0));
  });
}

logger.info('UniFi MCP server started (stdio)');
