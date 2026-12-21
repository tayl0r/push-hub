// Reference test from vps DEPLOY.md § The deployment helper. Copy as is, changing only the import path.
import { expect, it } from 'vitest'
import { resolveDeployment } from '../src/deployment.js'

it.each([
  ['development', 'development'],
  [undefined, 'production'],
  ['Development', 'production'],
  [' development ', 'production'],
])('DEPLOY_ENV %j is %s', (value, deployment) => {
  expect(resolveDeployment({ DEPLOY_ENV: value })).toBe(deployment)
})
