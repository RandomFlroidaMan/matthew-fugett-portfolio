// Provider errors can include credentials or payloads. Only expose fixed, known causes.
const reasons = new Map([
  ['UnauthorizedError', 'Vercel Queues could not authenticate the deployment.'],
  ['ForbiddenError', 'Vercel denied queue access for this deployment.'],
  ['BadRequestError', 'Vercel Queues rejected the scheduling request.'],
  ['ConsumerDiscoveryError', 'Vercel could not find the scheduled worker.'],
  ['ConsumerRegistryNotConfiguredError', 'Vercel has no queue worker registry configured.'],
  ['TooManyRequestsError', 'Vercel Queues is busy. Try again in a minute.'],
  ['InternalServerError', 'Vercel Queues is temporarily unavailable.']
]);

export function queueReason(error) {
  if (error?.message?.startsWith('Failed to get OIDC token')) return 'Vercel did not supply a queue sign-in token (OIDC).';
  if (error?.message?.startsWith('No deployment ID')) return 'Vercel did not supply the deployment ID.';
  return reasons.get(error?.name) || 'Could not reach Vercel Queues.';
}
