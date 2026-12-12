import { createAppRuntime } from '../../dist/server.js';
import { createNetlifyHandler } from '../../dist/netlify-function.js';
import type { NetlifyLambdaEvent } from '../../src/netlify-function.js';

let handlerPromise: ReturnType<typeof createHandler> | undefined;

function createHandler() {
  return createAppRuntime({ serveWeb: false }).then(({ app }) => createNetlifyHandler(app));
}

async function getHandler() {
  if (!handlerPromise) handlerPromise = createHandler();
  try {
    return await handlerPromise;
  } catch (error) {
    handlerPromise = undefined;
    throw error;
  }
}

export async function handler(event: NetlifyLambdaEvent) {
  const invoke = await getHandler();
  return invoke(event);
}
