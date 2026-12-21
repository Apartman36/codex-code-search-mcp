#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serveStdio, type StdioServerHandle } from '@modelcontextprotocol/server/stdio';
import { createApplication, type ApplicationServices, type CreateApplicationOptions } from './mcp/application.js';
import { createCodeSearchMcpServer } from './mcp/server.js';
import { sanitizeLogText } from './security/redaction.js';

export interface ServeCodeSearchOptions extends CreateApplicationOptions {
  app?: ApplicationServices;
  installSignalHandlers?: boolean;
}

export async function serveCodeSearchStdio(options: ServeCodeSearchOptions = {}): Promise<StdioServerHandle> {
  const app = options.app ?? await createApplication(options);
  await app.watchers.attachExisting().catch(error => {
    app.logger.warn('MCP server started without complete watcher attachment.', {
      error: error instanceof Error ? error.message : 'watcher startup failed'
    });
  });
  const transportHandle = serveStdio(
    () => createCodeSearchMcpServer(app),
    {
      onerror: error => app.logger.error('MCP stdio transport error.', { error: error.message })
    }
  );
  let closing = false;
  const handle: StdioServerHandle = {
    close: async () => {
      if (closing) return;
      closing = true;
      await Promise.allSettled([transportHandle.close(), app.watchers.close()]);
    }
  };

  if (options.installSignalHandlers !== false) {
    const close = (): void => {
      void handle.close().catch(error => {
        app.logger.error('MCP stdio shutdown failed.', {
          error: error instanceof Error ? error.message : 'unknown shutdown failure'
        });
      });
    };
    process.once('SIGINT', close);
    process.once('SIGTERM', close);
    process.stdin.once('end', close);
    process.stdin.once('close', close);
  }
  return handle;
}

async function main(): Promise<void> {
  await serveCodeSearchStdio();
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    const entryPath = realpathSync.native(resolve(entry));
    const modulePath = realpathSync.native(fileURLToPath(import.meta.url));
    return process.platform === 'win32'
      ? entryPath.toLowerCase() === modulePath.toLowerCase()
      : entryPath === modulePath;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  main().catch(error => {
    const message = sanitizeLogText(error instanceof Error ? error.message : 'MCP server failed to start.', 4_000);
    process.stderr.write(`${JSON.stringify({ level: 'error', message })}\n`);
    process.exitCode = 1;
  });
}
