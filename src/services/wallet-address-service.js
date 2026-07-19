'use strict';
/**
 * Sumsub Wallet Address Book（白名单钱包地址簿）服务。
 * Sumsub Wallet Address Book (whitelisted wallet address book) service.
 *
 * 实际逻辑已抽取到 modules/src/wallet-address（可独立发布为 npm 包），本文件只是把项目
 * 凭证接入该模块，并保留旧的函数式 API 以免改动调用方。
 * The actual logic now lives in modules/src/wallet-address (publishable as a standalone npm
 * package). This file just wires the project's credentials into that module and keeps the old
 * functional API so callers don't need to change.
 */
const { WalletAddressModule, WalletAddressService } = require('../../modules');
const sumsubClient = require('./sumsub-client');

const { service: walletAddressModule } = WalletAddressModule.forRoot({
  sumsub: sumsubClient.getRegistry(),
});

module.exports = {
  hashWalletAddress: (...args) => WalletAddressService.hashWalletAddress(...args),
  importWalletAddresses: (...args) => walletAddressModule.importWalletAddresses(...args),
  linkWalletToApplicant: (...args) => walletAddressModule.linkWalletToApplicant(...args),
};
