/** Which deployment this is. Only exactly 'development' is dev, so a missing or misspelt value reads as prod. */
export function resolveDeployment(env: NodeJS.ProcessEnv): 'production' | 'development' {
  return env.DEPLOY_ENV === 'development' ? 'development' : 'production'
}
