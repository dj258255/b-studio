// 통신 클라이언트(packages/phone-client)는 pnpm 작업 공간 안의 순수 TS 소스다. Metro가 작업 공간 밖의 파일을 읽도록 지켜볼 폴더에 넣고,
// 그 파일이 쓰는 tweetnacl은 이 앱의 node_modules에서 찾게 한다(작업 공간의 pnpm 설치와 섞이지 않는다)
const path = require('node:path');
const { getDefaultConfig } = require('expo/metro-config');

const projectRoot = __dirname;
const client = path.resolve(projectRoot, '../../packages/phone-client');
const config = getDefaultConfig(projectRoot);

config.watchFolders = [...(config.watchFolders ?? []), client];
config.resolver.nodeModulesPaths = [path.resolve(projectRoot, 'node_modules')];
config.resolver.extraNodeModules = { '@jangseung/phone-client': client };
module.exports = config;
