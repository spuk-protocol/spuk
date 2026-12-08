import { PHASE_DEVELOPMENT_SERVER } from 'next/constants.js';

// Local devnet (devnet.mjs). The build is a static export and has no proxy.
// The host condition keeps the API's protection against DNS rebinding.
const devnet = (source, path, port = 8787) => ({
  source: `/devnet${source}`,
  destination: `http://127.0.0.1:${port}${path}`,
  has: [{ type: 'host', value: '(localhost|127\\.0\\.0\\.1)' }],
});

export default function config(phase) {
  // agentRules false: `next dev` must not write AGENTS.md.
  if (phase !== PHASE_DEVELOPMENT_SERVER) return { agentRules: false, output: 'export' };
  return {
    agentRules: false,
    // A Lab run with real proofs can take longer than the default of 30 seconds.
    experimental: { proxyTimeout: 180_000 },
    // Only the routes the dashboard uses. Signed validator routes are not proxied.
    // Every destination uses a parameter: otherwise Next appends ?host= and the API,
    // which matches the exact path, answers 404.
    rewrites: async () => [
      devnet('/:route(height|tasks)', '/:route'),
      devnet('/tasks/:id(task-\\d+)', '/tasks/:id'),
      devnet('/demo/:name([a-z-]+)', '/demo/:name', 8788), // Lab page
    ],
  };
}
