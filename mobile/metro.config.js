const path = require('path')
const { getDefaultConfig } = require('expo/metro-config')

const projectRoot = __dirname
const monorepoRoot = path.resolve(projectRoot, '..')
const contractsSrc = path.resolve(monorepoRoot, 'packages/mobile-contracts/src')

const config = getDefaultConfig(projectRoot)

config.watchFolders = [...(config.watchFolders || []), path.resolve(monorepoRoot, 'packages')]
config.resolver.nodeModulesPaths = [
  path.resolve(projectRoot, 'node_modules'),
  path.resolve(monorepoRoot, 'node_modules'),
]

const defaultResolveRequest = config.resolver.resolveRequest
config.resolver.resolveRequest = (context, moduleName, platform) => {
  if (moduleName === '@contracts' || moduleName.startsWith('@contracts/')) {
    const sub = moduleName === '@contracts' ? 'index' : moduleName.slice('@contracts/'.length)
    const target = path.resolve(contractsSrc, sub)
    if (defaultResolveRequest) {
      return defaultResolveRequest(context, target, platform)
    }
    return context.resolveRequest(context, target, platform)
  }
  if (defaultResolveRequest) {
    return defaultResolveRequest(context, moduleName, platform)
  }
  return context.resolveRequest(context, moduleName, platform)
}

module.exports = config
