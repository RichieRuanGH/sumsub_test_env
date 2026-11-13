'use strict';
/**
 * 资产代码转换挂钩：把 Fireblocks 的 assetId（如 USDT_ERC20）转换成 Sumsub / 邮件里使用的
 * 通用币种代码 + 链（如 USDT + ETH）。
 * Asset-code conversion hook: turns a Fireblocks assetId (e.g. USDT_ERC20) into the generic
 * currency code + chain (e.g. USDT + ETH) used on Sumsub requests and in emails.
 *
 * 模块本身不依赖 Fireblocks，默认原样返回（独立发布成 npm 包时行为不变）；宿主应用启动时通过
 * setAssetResolver() 注入真正的转换函数。
 * The modules themselves don't depend on Fireblocks and return the input unchanged by default
 * (behavior is unchanged when published as a standalone npm package); the host application injects
 * the real converter at startup via setAssetResolver().
 */
let resolver = (currencyCode, cryptoChain) => ({ currencyCode, cryptoChain });

function setAssetResolver(fn) {
  resolver = typeof fn === 'function' ? fn : resolver;
}

/** @returns {{currencyCode: string, cryptoChain: string}} */
function resolveAsset(currencyCode, cryptoChain) {
  try {
    const r = resolver(currencyCode, cryptoChain);
    return { currencyCode: r?.currencyCode ?? currencyCode, cryptoChain: r?.cryptoChain ?? cryptoChain };
  } catch (e) {
    // 转换失败绝不能影响提交/发信主流程，退回原值
    // A conversion failure must never break the submit/send main flow — fall back to the input
    console.warn('[AssetResolver] 转换失败，使用原值:', e.message);
    return { currencyCode, cryptoChain };
  }
}

module.exports = { setAssetResolver, resolveAsset };
