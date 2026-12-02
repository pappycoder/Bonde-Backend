export interface QueueGeneration {
  key: string;
  deploymentId: string;
}

export function queueGeneration(
  env: Record<string, string | undefined>,
): QueueGeneration | undefined {
  if (!env.VERCEL_DEPLOYMENT_ID) return;
  const channel =
    env.VERCEL_ENV === 'production'
      ? 'production'
      : `${env.VERCEL_ENV || 'development'}:${env.VERCEL_GIT_COMMIT_REF || 'default'}`;
  return {
    key: `bonde:queues:${env.VERCEL_PROJECT_ID || 'bonde-backend'}:${encodeURIComponent(channel)}:active`,
    deploymentId: env.VERCEL_DEPLOYMENT_ID,
  };
}
