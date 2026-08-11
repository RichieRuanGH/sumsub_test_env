#!/usr/bin/env node
/**
 * CLI 脚本：创建一个登录账号（v1 没有自助注册，也没有管理页面，加账号一律用这个脚本）。
 * CLI script: creates a login account (v1 has no self-registration and no admin UI — adding an
 * account always goes through this script).
 *
 * 用法：
 * Usage:
 *   node scripts/create-admin-user.js <username> <password> [displayName]
 *
 * 容器内执行（DATABASE_URL 需要指向 docker-compose 里的 postgres 服务）：
 * Run inside the container (DATABASE_URL must point at the docker-compose postgres service):
 *   docker exec -it sumsub-app node scripts/create-admin-user.js admin 'S0meStr0ngPassw0rd!'
 */
'use strict';

const userPersist = require('../src/services/user-persistence-service');

async function main() {
  const [username, password, displayName] = process.argv.slice(2);
  if (!username || !password) {
    console.error('用法: node scripts/create-admin-user.js <username> <password> [displayName]');
    process.exit(1);
  }
  if (password.length < 8) {
    console.error('密码至少 8 位');
    process.exit(1);
  }

  const user = await userPersist.createUser({ username, password, displayName });
  console.log(`账号已创建: id=${user.id} username=${user.username}`);
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error('创建失败:', e.message);
    process.exit(1);
  });
