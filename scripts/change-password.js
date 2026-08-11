#!/usr/bin/env node
/**
 * CLI 脚本：修改一个已存在账号的密码（v1 没有改密码的接口/页面，一律用这个脚本）。
 * CLI script: changes an existing account's password (v1 has no change-password endpoint/page —
 * always goes through this script).
 *
 * 用法：
 * Usage:
 *   node scripts/change-password.js <username> <newPassword>
 *
 * 容器内执行（DATABASE_URL 需要指向 docker-compose 里的 postgres 服务）：
 * Run inside the container (DATABASE_URL must point at the docker-compose postgres service):
 *   docker exec -it sumsub-app node scripts/change-password.js admin 'N3wStr0ngPassw0rd!'
 *
 * 改密码不影响该账号当前已登录的 session（session 里只存了 id/username/displayName，不存
 * 密码本身）——如果要强制其它设备立即重新登录，需要另外清空 session 表对应的行，这个脚本
 * 不做这件事。
 * Changing the password doesn't affect that account's currently-logged-in sessions (a session only
 * stores id/username/displayName, never the password itself) — to force other devices to
 * re-authenticate immediately, you'd need to separately clear the corresponding row(s) in the
 * session table; this script doesn't do that.
 */
'use strict';

const userPersist = require('../src/services/user-persistence-service');

async function main() {
  const [username, newPassword] = process.argv.slice(2);
  if (!username || !newPassword) {
    console.error('用法: node scripts/change-password.js <username> <newPassword>');
    process.exit(1);
  }
  if (newPassword.length < 8) {
    console.error('密码至少 8 位');
    process.exit(1);
  }

  const user = await userPersist.findByUsername(username);
  if (!user) {
    console.error(`账号不存在: ${username}`);
    process.exit(1);
  }

  await userPersist.changePassword(user.id, newPassword);
  console.log(`密码已更新: id=${user.id} username=${user.username}`);
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error('修改失败:', e.message);
    process.exit(1);
  });
