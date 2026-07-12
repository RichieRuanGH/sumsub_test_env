#!/usr/bin/env node
/**
 * CLI 测试脚本：模拟 Fireblocks 出金交易 → Sumsub Travel Rule
 * CLI test script: simulate a Fireblocks outbound transaction → Sumsub Travel Rule
 *
 * 用法：
 * Usage:
 *   node scripts/test-mock-tr.js                              # 分支2：新钱包，生成 WebSDK + 发邮件 / Branch 2: new wallet, generate WebSDK + send email
 *   node scripts/test-mock-tr.js --branch1                   # 分支1：自动查询已有 case 的钱包，直接提交 TR / Branch 1: auto-query wallet of an existing case, submit TR directly
 *   node scripts/test-mock-tr.js --wallet=0xABC --branch1    # 分支1：指定已有 case 的钱包 / Branch 1: specify the wallet of an existing case
 *   node scripts/test-mock-tr.js --email=you@example.com     # 指定邮件收件人 / specify the email recipient
 *   node scripts/test-mock-tr.js --amount=5 --asset=BTC      # 指定金额和币种 / specify amount and currency
 *
 * 快捷 npm scripts（package.json 中已配置）：
 * Shortcut npm scripts (already configured in package.json):
 *   npm run test:mock               → 分支2 / Branch 2
 *   npm run test:mock:email         → 分支2 + 发送到 DEFAULT_NOTIFY_EMAIL / Branch 2 + send to DEFAULT_NOTIFY_EMAIL
 *   npm run test:mock:branch1       → 分支1 / Branch 1
 */
'use strict';
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });

const axios  = require('axios');
const BASE   = 'http://localhost:3000';

// ── 参数解析 ──────────────────────────────────────────
// ── Argument parsing ──────────────────────────────────────────
function getArg(args, key) {
  const byEq    = args.find(a => a.startsWith(`--${key}=`));
  const bySpace = args.indexOf(`--${key}`);
  if (byEq)    return byEq.split('=').slice(1).join('=');
  if (bySpace !== -1 && args[bySpace + 1] && !args[bySpace + 1].startsWith('--'))
    return args[bySpace + 1];
  return null;
}

async function main() {
  const args    = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) return printHelp();

  const email   = getArg(args, 'email')  || process.env.DEFAULT_NOTIFY_EMAIL || '';
  const amount  = getArg(args, 'amount') || '1.0';
  const asset   = getArg(args, 'asset')  || 'ETH';
  const name    = getArg(args, 'name')   || '';
  const branch1 = args.includes('--branch1');
  let wallet    = getArg(args, 'wallet') || '';

  console.log('═══════════════════════════════════════════════════');
  console.log('  Fireblocks → Sumsub Travel Rule  CLI 测试工具    ');
  console.log('═══════════════════════════════════════════════════\n');

  // ── 分支1：自动查找已有 case 的钱包 ──────────────────
  // ── Branch 1: automatically find the wallet of an existing case ──────────────────
  if (branch1 && !wallet) {
    console.log('🔍 查询已有 KYT 记录，寻找可触发分支1的钱包...\n');
    try {
      const { data } = await axios.get(`${BASE}/api/tr/txns?limit=10`);
      const txns = data?.data?.list || data?.data?.items || [];
      if (txns.length === 0) {
        console.log('⚠️  无已有 KYT 记录。改用随机新钱包（将触发分支2）。\n');
      } else {
        const txn = txns.find(t => t.info?.applicantWalletAddress);
        wallet = txn?.info?.applicantWalletAddress || '';
        if (wallet) {
          console.log(`✅ 找到已有记录：`);
          console.log(`   钱包:        ${wallet}`);
          console.log(`   applicantId: ${txn.applicantId}`);
          console.log(`   txnId:       ${txn.id}\n`);
        } else {
          console.log('⚠️  记录中无可用钱包地址，改用随机新钱包。\n');
        }
      }
    } catch (e) {
      if (e.code === 'ECONNREFUSED') return fatalNoServer();
      console.log(`⚠️  查询失败 (${e.message})，继续使用随机新钱包。\n`);
    }
  }

  const fromWallet = wallet || `0xMockNew_${Date.now()}`;
  const toWallet   = `0xCounterparty_${Date.now().toString().slice(-8)}`;

  console.log('📤 发送模拟出金交易：');
  console.log(`   fromWallet: ${fromWallet}`);
  console.log(`   toWallet:   ${toWallet}`);
  console.log(`   amount:     ${amount} ${asset}`);
  if (email) console.log(`   email:      ${email}`);
  if (name)  console.log(`   name:       ${name}`);
  console.log();

  try {
    const { data } = await axios.post(`${BASE}/api/fireblocks/test/outbound`, {
      fromWallet,
      toWallet,
      amount,
      asset,
      email : email || undefined,
      name  : name  || undefined,
    });

    if (!data.success) {
      console.error('❌ API 返回失败：', JSON.stringify(data, null, 2));
      process.exit(1);
    }

    const r = data.result;
    console.log('✅ 执行结果：');
    console.log(`   action:      ${r.action}`);
    console.log(`   applicantId: ${r.applicantId || '-'}`);

    if (r.action === 'direct_submit') {
      console.log('\n📋 分支1 — 已有 case，直接提交 Travel Rule');
      console.log(`   existingTxnId: ${r.existingTxnId}`);
      console.log('\n🔍 查看 Sumsub KYT 记录：');
      console.log(`   本地 API:      ${BASE}/api/tr/txns?limit=5`);
      console.log(`   Sumsub 面板:   https://cockpit.sumsub.com/checkus#/kyt`);

    } else if (r.action === 'websdk_created') {
      console.log('\n📋 分支2 — 新 case，生成 WebSDK');
      console.log(`   emailSent: ${r.emailSent}`);
      if (r.emailSent) console.log(`   邮件已发送至: ${email}`);
      else              console.log('   ⚠️  未配置邮箱，邮件未发送');
    }

    if (data.redirectUrl) {
      console.log('\n🌐 在浏览器中打开（表单已预填交易信息）：');
      console.log(`   ${data.redirectUrl}`);
    }

    console.log('\n📊 完整响应：');
    console.log(JSON.stringify(data, null, 2));

  } catch (e) {
    if (e.code === 'ECONNREFUSED') return fatalNoServer();
    console.error('❌ 请求失败：', e.response?.data || e.message);
    process.exit(1);
  }
}

function fatalNoServer() {
  console.error('❌ 无法连接服务器（ECONNREFUSED）');
  console.error('   请先启动服务：npm start  或  npm run dev');
  process.exit(1);
}

function printHelp() {
  console.log(`
用法：node scripts/test-mock-tr.js [选项]

选项：
  --email=<addr>    收件邮箱（默认读 DEFAULT_NOTIFY_EMAIL）
  --name=<name>     收件人姓名
  --wallet=<addr>   发送方钱包地址（使用已有 KYT 记录的钱包可触发分支1）
  --amount=<num>    金额（默认 1.0）
  --asset=<sym>     币种（默认 ETH）
  --branch1         自动查询已有 KYT 记录的钱包，触发分支1（直接提交 TR）
  --help / -h       显示此帮助

示例：
  node scripts/test-mock-tr.js
  node scripts/test-mock-tr.js --branch1
  node scripts/test-mock-tr.js --email=me@example.com --amount=5 --asset=BTC
  node scripts/test-mock-tr.js --wallet=0xABC123 --email=me@example.com
`);
}

main();
